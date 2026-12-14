import { createECDH } from "node:crypto";
import { fetch as undiciFetch, Response as UndiciResponse } from "undici";
import { encryptPushAuth } from "@/server/app-secrets";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { closeEndedOsNotifications, NotificationCardsStore } from "@/lib/notification-card-store";
import type { JsonValue } from "@/lib/json-value";
import { resetServerEnvCache } from "@/env/server";
import { DEFAULT_NOTIFICATION_PREFS } from "@/lib/notification-categories";
import {
  accounts,
  externalFailureCauses,
  members,
  projects,
  taskEffects,
  tasks,
  userNotifications,
  userPushSubscriptions,
  users,
} from "@/server/db/schema";
import { dbNowMinus } from "@/server/db/sql-clock";
import { ackTaskNotifications, raiseNotification } from "@/server/notifications/notifications";
import {
  claimDueNotificationPushes,
  runNotificationPushSender,
  sendClaimedNotificationPush,
  type NotificationPushTransport,
} from "@/server/notifications/push-sender";
import {
  buildPushPayload,
  resolvePushUrl,
  getWebPush,
  _resetWebPushForTests,
} from "@/server/notifications/web-push";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { must } from "../helpers/assert";

const lookup = vi.hoisted(() =>
  vi.fn<(host: string) => Promise<{ address: string; family: number }[]>>(),
);
vi.mock("node:dns/promises", async (original) => ({
  ...(await original<typeof import("node:dns/promises")>()),
  lookup,
}));
vi.mock("undici", async (original) => ({
  ...(await original<typeof import("undici")>()),
  fetch: vi.fn(),
}));

function configureVapid() {
  vi.stubEnv(
    "VAPID_PUBLIC_KEY",
    "BDpVzEzQrq98UbR1r7MyimKTDWQq9kdEbAlICd-G-J0CJ_AlyyC_pw4bKiTFkw3btYUO0rTvTZD5_04-2c7PdFo",
  );
  vi.stubEnv("VAPID_PRIVATE_KEY", "SWB8eKizdeZVyT4MOTpMkEHRZlh54FMRr51TKFCe5Po");
  vi.stubEnv("VAPID_SUBJECT", "mailto:test@example.com");
}

type TestDb = Awaited<ReturnType<typeof createTestDatabase>>["db"];
type TaskFixture = Awaited<ReturnType<typeof scaffoldTask>>;
async function fixture(run: (db: TestDb, f: TaskFixture) => Promise<void>): Promise<void> {
  const { db, pglite } = await createTestDatabase();
  try {
    await run(db, await scaffoldTask(db, { withWorker: false }));
  } finally {
    await destroyTestDatabase(pglite);
  }
}
async function raise(db: TestDb, f: TaskFixture, title = "Progress") {
  await db.transaction(async (tx) => {
    await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, f.taskId)).for("update");
    await raiseNotification(tx, {
      userId: f.userId,
      taskId: f.taskId,
      category: "goalMilestone",
      subjectRef: `goal-progress:${f.taskId}`,
      title,
      body: "One milestone",
      url: "/test/tasks/1?view=result",
    });
  });
  const [row] = await db.select().from(userNotifications);
  return must(row, "notification raised");
}
async function due(db: TestDb, id: string) {
  await db
    .update(userNotifications)
    .set({ pushDueAt: dbNowMinus(sql`interval '1 second'`) })
    .where(eq(userNotifications.id, id));
}
async function subscribe(
  db: TestDb,
  userId: string,
  id = "device-a",
  origin: string | null = null,
  endpoint = `https://push.example.test/${id}`,
) {
  await db.insert(userPushSubscriptions).values({
    id,
    userId,
    endpoint,
    p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
    auth: encryptPushAuth(endpoint, Buffer.alloc(16, 1).toString("base64url")),
    origin,
  });
}
async function row(db: TestDb, id: string) {
  return must(
    (await db.select().from(userNotifications).where(eq(userNotifications.id, id)))[0],
    "notification exists",
  );
}
beforeEach(() => {
  lookup.mockReset().mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
  vi.mocked(undiciFetch)
    .mockReset()
    .mockImplementation(() => Promise.resolve(new UndiciResponse(null, { status: 201 })));
  resetServerEnvCache();
  _resetWebPushForTests();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetServerEnvCache();
  _resetWebPushForTests();
});

describe("notification push queue", () => {
  it("waits five minutes and preserves the episode due time on overwrite", async () =>
    fixture(async (db, f) => {
      const first = await raise(db, f);
      expect(must(first.pushDueAt, "push due").getTime() - first.createdAt.getTime()).toBe(300_000);
      expect(await claimDueNotificationPushes(db)).toEqual([]);
      const replacement = await raise(db, f, "Current progress");
      expect(replacement.id).toBe(first.id);
      expect(replacement.pushDueAt).toEqual(first.pushDueAt);
      await due(db, first.id);
      await subscribe(db, f.userId);
      const send = vi.fn<NotificationPushTransport>(() => Promise.resolve());
      await runNotificationPushSender(db, { getTransport: () => send });
      expect(send).toHaveBeenCalledOnce();
      const payload = JSON.parse(String(send.mock.calls[0]?.[1])) as JsonValue;
      expect(payload).toMatchObject({
        web_push: 8030,
        notification: { title: "Current progress", tag: `unc:${f.taskId}:green` },
        unc: { notificationId: first.id, accountId: f.accountId },
      });
      expect((await row(db, first.id)).pushStatus).toBe("sent");
      expect((await row(db, first.id)).pushedAt).toBeInstanceOf(Date);
    }));

  it("does not send after an ack commits between claim and send", async () =>
    fixture(async (db, f) => {
      const n = await raise(db, f);
      await due(db, n.id);
      await subscribe(db, f.userId);
      const claim = must((await claimDueNotificationPushes(db))[0], "claim");
      await db.transaction((tx) => ackTaskNotifications(tx, f.userId, f.taskId));
      const send = vi.fn<NotificationPushTransport>(() => Promise.resolve());
      await sendClaimedNotificationPush(db, claim, { getTransport: () => send });
      expect(send).not.toHaveBeenCalled();
      expect((await row(db, n.id)).state).toBe("acked");
    }));

  it("routes each device's notification to its task URL", async () =>
    fixture(async (db, f) => {
      vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
      vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "true");
      resetServerEnvCache();
      await db.update(accounts).set({ slug: "acme" }).where(eq(accounts.id, f.accountId));
      await db.update(projects).set({ slug: "web" }).where(eq(projects.id, f.projectId));
      const n = await raise(db, f);
      await due(db, n.id);
      await subscribe(db, f.userId);
      await subscribe(db, f.userId, "device-acme", "https://acme.unc.test");
      await subscribe(db, f.userId, "device-beta", "https://beta.unc.test");
      const send = vi.fn<NotificationPushTransport>(() => Promise.resolve());
      await runNotificationPushSender(db, { getTransport: () => send });
      expect(send).toHaveBeenCalledTimes(3);
      const sent = new Map(
        send.mock.calls.map(([sub, payload]) => [
          sub.endpoint,
          JSON.parse(payload) as { notification: { navigate: string } },
        ]),
      );
      const suffix = `/web/${String(f.taskNumber)}?view=result&unc_ack=${n.id}`;
      for (const [device, expected] of [
        ["device-a", `https://unc.test/acme${suffix}`],
        ["device-acme", `https://acme.unc.test${suffix}`],
        ["device-beta", `https://acme.unc.test${suffix}`],
      ] as const) {
        const payload = sent.get(`https://push.example.test/${device}`);
        expect(payload?.notification.navigate).toBe(expected);
      }
    }));

  it("rechecks before each device and cannot settle an in-flight ack", async () =>
    fixture(async (db, f) => {
      const n = await raise(db, f);
      await due(db, n.id);
      await subscribe(db, f.userId);
      await subscribe(db, f.userId, "device-b");
      const send = vi.fn<NotificationPushTransport>(async () => {
        await db.transaction((tx) => ackTaskNotifications(tx, f.userId, f.taskId));
      });
      await runNotificationPushSender(db, { getTransport: () => send });
      expect(send).toHaveBeenCalledOnce();
      expect(await row(db, n.id)).toMatchObject({
        state: "acked",
        pushedAt: null,
        pushClaimToken: null,
      });
    }));

  it("reloads overwritten text before the second device request", async () =>
    fixture(async (db, f) => {
      const n = await raise(db, f);
      await due(db, n.id);
      await subscribe(db, f.userId);
      await subscribe(db, f.userId, "device-b");
      const payloads: string[] = [];
      const send = vi.fn<NotificationPushTransport>(async (_sub, payload) => {
        payloads.push(payload);
        if (payloads.length === 1) await raise(db, f, "Revised progress");
      });
      await runNotificationPushSender(db, { getTransport: () => send });
      expect(JSON.parse(must(payloads[1], "second payload"))).toMatchObject({
        notification: { title: "Revised progress" },
      });
      expect((await row(db, n.id)).pushStatus).toBe("sent");
    }));

  it.each(["no VAPID", "no subscription", "disabled category"])(
    "suppresses %s while keeping the card",
    async (reason) =>
      fixture(async (db, f) => {
        const n = await raise(db, f);
        await due(db, n.id);
        if (reason !== "no subscription") await subscribe(db, f.userId);
        if (reason === "disabled category")
          await db
            .update(users)
            .set({ notificationPrefs: { ...DEFAULT_NOTIFICATION_PREFS, goalMilestone: false } })
            .where(eq(users.id, f.userId));
        const send = vi.fn<NotificationPushTransport>(() => Promise.resolve());
        await runNotificationPushSender(db, {
          getTransport: () => (reason === "no VAPID" ? null : send),
        });
        expect(send).not.toHaveBeenCalled();
        expect(await row(db, n.id)).toMatchObject({ state: "pending", pushStatus: "suppressed" });
      }),
  );

  it("resolves a missing subject or account membership without sending", async () =>
    fixture(async (db, f) => {
      const n = await raise(db, f);
      await due(db, n.id);
      await subscribe(db, f.userId);
      await db.delete(members).where(eq(members.userId, f.userId));
      const send = vi.fn<NotificationPushTransport>(() => Promise.resolve());
      await runNotificationPushSender(db, { getTransport: () => send });
      expect(send).not.toHaveBeenCalled();
      expect((await row(db, n.id)).state).toBe("resolved");
      const next = await raise(db, f);
      await db
        .update(userNotifications)
        .set({ subjectRef: "todo:missing" })
        .where(eq(userNotifications.id, next.id));
      await due(db, next.id);
      await runNotificationPushSender(db, { getTransport: () => send });
      expect((await row(db, next.id)).state).toBe("resolved");
    }));

  it.each([404, 410])("deletes HTTP %i subscriptions and finishes the row", async (statusCode) =>
    fixture(async (db, f) => {
      const n = await raise(db, f);
      await due(db, n.id);
      await subscribe(db, f.userId);
      await runNotificationPushSender(db, {
        getTransport: () => () =>
          Promise.reject(Object.assign(new Error("Expired subscription"), { statusCode })),
      });
      expect(await db.select().from(userPushSubscriptions)).toEqual([]);
      expect((await row(db, n.id)).pushStatus).toBe("sent");
    }),
  );

  it("retries every device after transient failures across more than five claims", async () =>
    fixture(async (db, f) => {
      const n = await raise(db, f);
      await subscribe(db, f.userId);
      await subscribe(db, f.userId, "device-b");
      const send = vi.fn<NotificationPushTransport>(() =>
        Promise.reject(
          Object.assign(new Error("secret provider body"), {
            statusCode: 503,
            endpoint: "secret endpoint",
          }),
        ),
      );
      await due(db, n.id);
      let now = new Date("2030-01-02T10:00:00Z");
      for (let attempt = 1; attempt <= 6; attempt++) {
        await runNotificationPushSender(db, { now, getTransport: () => send });
        const current = await row(db, n.id);
        expect(current.pushAttempts).toBe(attempt);
        expect(current.pushLastError).toBe("http:503");
        expect(current.pushStatus).toBe("queued");
        now = must(current.pushDueAt, "push due");
        expect(current.pushClaimToken).toBeNull();
      }
      expect(send).toHaveBeenCalledTimes(12);
      await runNotificationPushSender(db, { getTransport: () => send });
      expect(send).toHaveBeenCalledTimes(12);
    }));

  it("backs off an expired lease without another immediate claim", async () =>
    fixture(async (db, f) => {
      const n = await raise(db, f);
      await due(db, n.id);
      await db
        .update(userNotifications)
        .set({
          pushAttempts: 5,
          pushClaimToken: "expired",
          pushClaimedUntil: dbNowMinus(sql`interval '1 second'`),
        })
        .where(eq(userNotifications.id, n.id));
      expect(await claimDueNotificationPushes(db)).toEqual([]);
      expect(await row(db, n.id)).toMatchObject({
        pushStatus: "queued",
        pushAttempts: 5,
        pushRetryAttempts: 1,
        pushClaimToken: null,
        pushLastError: "push lease expired before completion",
      });
    }));

  it("tries every device and permanently fails other 4xx responses", async () =>
    fixture(async (db, f) => {
      const n = await raise(db, f);
      await due(db, n.id);
      await subscribe(db, f.userId);
      await subscribe(db, f.userId, "device-b");
      const send = vi.fn<NotificationPushTransport>(() =>
        Promise.reject(Object.assign(new Error("Provider details"), { statusCode: 400 })),
      );
      await runNotificationPushSender(db, { getTransport: () => send });
      expect(send).toHaveBeenCalledTimes(2);
      expect(await row(db, n.id)).toMatchObject({
        pushStatus: "failed",
        pushAttempts: 1,
        pushLastError: "http:400",
      });
    }));

  it("uses default-on preferences when a stored category key is missing", async () =>
    fixture(async (db, f) => {
      const n = await raise(db, f);
      await due(db, n.id);
      await subscribe(db, f.userId);
      await db.execute(
        sql`UPDATE users SET notification_prefs = '{}'::jsonb WHERE id = ${f.userId}`,
      );
      const send = vi.fn<NotificationPushTransport>(() => Promise.resolve());
      await runNotificationPushSender(db, { getTransport: () => send });
      expect(send).toHaveBeenCalledOnce();
    }));

  it.each([429, "network"])("retries %s failures with a 1s first backoff", async (status) =>
    fixture(async (db, f) => {
      const n = await raise(db, f);
      await due(db, n.id);
      await subscribe(db, f.userId);
      const error =
        status === "network"
          ? new Error("Network details")
          : Object.assign(new Error("Provider details"), { statusCode: status });
      await runNotificationPushSender(db, { getTransport: () => () => Promise.reject(error) });
      const current = await row(db, n.id);
      expect(current.pushStatus).toBe("queued");
      expect(current.pushAttempts).toBe(1);
      expect(must(current.pushDueAt, "push due").getTime() - current.updatedAt.getTime()).toBe(
        1000,
      );
      expect(current.pushLastError).toBe(status === "network" ? "network" : "http:429");
    }),
  );

  it("reclaims expired leases and fences the previous token", async () =>
    fixture(async (db, f) => {
      const n = await raise(db, f);
      await due(db, n.id);
      await subscribe(db, f.userId);
      const old = must((await claimDueNotificationPushes(db))[0], "old claim");
      expect(await claimDueNotificationPushes(db)).toEqual([]);
      await db
        .update(userNotifications)
        .set({ pushClaimedUntil: dbNowMinus(sql`interval '1 second'`) })
        .where(eq(userNotifications.id, n.id));
      expect(await claimDueNotificationPushes(db)).toEqual([]);
      const recovered = await row(db, n.id);
      const current = must(
        (
          await claimDueNotificationPushes(db, {
            now: must(recovered.pushRetryNotBefore, "retry deadline"),
          })
        )[0],
        "new claim",
      );
      expect(current.token).not.toBe(old.token);
      const send = vi.fn<NotificationPushTransport>(() => Promise.resolve());
      await sendClaimedNotificationPush(db, old, { getTransport: () => send });
      expect(send).not.toHaveBeenCalled();
      await sendClaimedNotificationPush(db, current, { getTransport: () => send });
      expect(send).toHaveBeenCalledOnce();
      expect((await row(db, n.id)).pushAttempts).toBe(2);
    }));
});

it("builds an absolute ack URL and identifies native notifications for dismissal", async () => {
  vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
  const input = {
    id: "notice",
    taskId: "task",
    accountId: "account",
    severity: "red" as const,
    title: "Task errored",
    body: "Fix auth",
    url: "/tasks/405?view=result",
  };
  const payload = buildPushPayload(input);
  const identity = { notificationId: "notice", accountId: "account" };
  expect(payload).toEqual({
    web_push: 8030,
    unc: identity,
    notification: {
      title: input.title,
      body: input.body,
      tag: "unc:task:red",
      navigate: "https://unc.test/tasks/405?view=result&unc_ack=notice",
      data: identity,
    },
  });
  const close = vi.fn();
  const registration = {
    getNotifications: () => Promise.resolve([{ ...payload.notification, close }]),
  };
  const store = new NotificationCardsStore();
  await closeEndedOsNotifications(registration, store.getSnapshot);
  expect(close).not.toHaveBeenCalled();
  store.apply({ accountId: input.accountId, issuedAt: new Date(1), cards: [] });
  await closeEndedOsNotifications(registration, store.getSnapshot);
  expect(close).toHaveBeenCalledOnce();
});

it("chooses the subscriber's origin, including cross-account and colliding projects", () => {
  vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
  vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "true");
  const task = { accountSlug: "acme", canonicalPath: "/acme/web/7" };
  const path = "/acme/web/7?unc_ack=row#result";
  expect(resolvePushUrl(task, path, null)).toBe("https://unc.test/acme/web/7?unc_ack=row#result");
  expect(resolvePushUrl(task, path, "https://acme.unc.test")).toBe(
    "https://acme.unc.test/web/7?unc_ack=row#result",
  );
  expect(resolvePushUrl(task, path, "https://beta.unc.test")).toBe(
    "https://acme.unc.test/web/7?unc_ack=row#result",
  );
  expect(
    resolvePushUrl({ ...task, canonicalPath: "/acme/api/7" }, path, "https://acme.unc.test"),
  ).toBe("https://unc.test/acme/api/7?unc_ack=row#result");
});

it.each(["web", "api"])(
  "delivers persisted push effects for the project %s to apex and tenant subscribers",
  async (slug) =>
    fixture(async (db, f) => {
      configureVapid();
      vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
      vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "true");
      resetServerEnvCache();
      _resetWebPushForTests();
      await db.update(accounts).set({ slug: "acme" }).where(eq(accounts.id, f.accountId));
      await db.update(projects).set({ slug }).where(eq(projects.id, f.projectId));
      await subscribe(db, f.userId);
      await subscribe(db, f.userId, "device-b", "https://acme.unc.test");
      const path = `/acme/${slug}/${String(f.taskNumber)}?unc_ack=existing`;
      const send = vi.spyOn(must(getWebPush(), "VAPID configured"), "generateRequestDetails");
      const armed = await db.transaction((tx) =>
        armOriginKeyEffects(
          tx,
          {
            taskId: f.taskId,
            originCycle: 1,
            originKey: stableTaskEffectOriginKey("notification_test", ulid()),
          },
          preallocateEffectIntents([
            {
              kind: "web_push",
              target: `user:${f.userId}`,
              payload: {
                stage: "fanout",
                userId: f.userId,
                category: "goalMilestone",
                title: "Legacy",
                body: "Queued",
                url: path,
              },
            },
          ]),
        ),
      );
      await runEffectSweep(db, { effectIds: armed.map((effect) => effect.id) });
      const children = await db
        .select()
        .from(taskEffects)
        .where(
          eq(
            taskEffects.originKey,
            stableTaskEffectOriginKey("web_push_fanout", must(armed[0], "fanout").id),
          ),
        );
      await runEffectSweep(db, { effectIds: children.map((effect) => effect.id) });
      expect(send).toHaveBeenCalledTimes(2);
      const sent = new Map(
        send.mock.calls.map(([sub, payload]) => [
          sub.endpoint,
          JSON.parse(String(payload)) as { title: string; body: string; url: string },
        ]),
      );
      expect(sent.get("https://push.example.test/device-a")).toEqual({
        title: "Legacy",
        body: "Queued",
        url: `https://unc.test${path}`,
      });
      expect(sent.get("https://push.example.test/device-b")).toEqual({
        title: "Legacy",
        body: "Queued",
        url:
          slug === "api"
            ? `https://unc.test${path}`
            : `https://acme.unc.test/${slug}/${String(f.taskNumber)}?unc_ack=existing`,
      });
    }),
);

async function legacyEffect(db: TestDb, f: TaskFixture, subscriptionId: string) {
  const armed = await db.transaction((tx) =>
    armOriginKeyEffects(
      tx,
      {
        taskId: f.taskId,
        originCycle: 1,
        originKey: stableTaskEffectOriginKey("encrypted_legacy", ulid()),
      },
      preallocateEffectIntents([
        {
          kind: "web_push",
          target: `subscription:${subscriptionId}`,
          payload: {
            stage: "subscription",
            subscriptionId,
            userId: f.userId,
            title: "Legacy",
            body: "Queued",
            url: "/task",
          },
        },
      ]),
    ),
  );
  const effect = must(
    (
      await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, must(armed[0], "Armed effect").id))
    )[0],
    "Persisted effect",
  );
  return effect;
}

it("legacy web_push refuses endpoint-transplanted ciphertext before transport I/O", async () =>
  fixture(async (db, f) => {
    configureVapid();
    resetServerEnvCache();
    _resetWebPushForTests();
    await subscribe(db, f.userId);
    await db
      .update(userPushSubscriptions)
      .set({ endpoint: "https://push.example.test/transplanted" });
    const send = vi.spyOn(must(getWebPush(), "VAPID configured"), "generateRequestDetails");
    const effect = await legacyEffect(db, f, "device-a");
    const result = await EFFECT_HANDLERS.web_push(effect, { db });
    expect(result).toMatchObject({ outcome: "retryable", error: "Internal server error" });
    expect(send).not.toHaveBeenCalled();
    expect((await db.select().from(userPushSubscriptions))[0]?.auth).toMatch(/^as1\.test\./);
  }));

it.each(["queue", "effect"] as const)("enforces endpoint policy in the %s sender", async (path) =>
  fixture(async (db, f) => {
    configureVapid();
    lookup.mockImplementation((host) =>
      Promise.resolve(
        host === "private.test"
          ? [
              { address: "8.8.8.8", family: 4 },
              { address: "10.1.2.3", family: 4 },
            ]
          : [{ address: "8.8.8.8", family: 4 }],
      ),
    );
    const subscriptions = {
      insecure: "http://insecure.test/push",
      literal: "https://127.0.0.1/push",
      mixed: "https://private.test/push",
      public: "https://public.test/push",
    };
    for (const [id, endpoint] of Object.entries(subscriptions)) {
      await subscribe(db, f.userId, id, null, endpoint);
    }
    if (path === "queue") {
      const n = await raise(db, f);
      await due(db, n.id);
      await sendClaimedNotificationPush(
        db,
        must((await claimDueNotificationPushes(db))[0], "claim"),
      );
      expect(await row(db, n.id)).toMatchObject({
        pushStatus: "sent",
        pushRetryAttempts: 0,
        pushLastError: null,
      });
    } else {
      for (const id of Object.keys(subscriptions)) {
        const effect = await legacyEffect(db, f, id);
        expect(await EFFECT_HANDLERS.web_push(effect, { db })).toMatchObject({
          outcome: "succeeded",
        });
      }
    }
    expect(await db.select({ id: userPushSubscriptions.id }).from(userPushSubscriptions)).toEqual([
      { id: "public" },
    ]);
    expect(await db.select().from(externalFailureCauses)).toHaveLength(0);
    expect(undiciFetch).toHaveBeenCalledOnce();
    const [url, init] = must(vi.mocked(undiciFetch).mock.calls[0], "public request");
    expect(url).toEqual(new URL(subscriptions.public));
    expect(init?.body).toBeInstanceOf(ArrayBuffer);
    expect(init).toMatchObject({
      method: "POST",
      redirect: "manual",
    });
    const headers = new Headers(init?.headers as [string, string][]);
    expect(headers.get("authorization")).toMatch(/^vapid /);
    expect(headers.get("content-encoding")).toBe("aes128gcm");
  }),
);

it.each([410, 503])("preserves provider HTTP %i in the queue", async (status) =>
  fixture(async (db, f) => {
    configureVapid();
    vi.mocked(undiciFetch).mockResolvedValue(new UndiciResponse(null, { status }));
    await subscribe(db, f.userId);
    const n = await raise(db, f);
    await due(db, n.id);
    await runNotificationPushSender(db);
    expect(undiciFetch).toHaveBeenCalledOnce();
    expect(await db.select().from(userPushSubscriptions)).toHaveLength(status === 410 ? 0 : 1);
    expect(await row(db, n.id)).toMatchObject(
      status === 410
        ? { pushStatus: "sent", pushRetryAttempts: 0 }
        : { pushStatus: "queued", pushLastError: "http:503" },
    );
  }),
);

it.each([
  { publicUrl: "https://unc.test", subject: "", sub: "https://unc.test" },
  { publicUrl: "http://localhost:3000", subject: "", sub: null },
  {
    publicUrl: "http://localhost:3000",
    subject: "mailto:ops@unc.test",
    sub: "mailto:ops@unc.test",
  },
  { publicUrl: "https://unc.test", subject: "mailto:ops@unc.test", sub: "mailto:ops@unc.test" },
])(
  "signs as $sub for public URL $publicUrl and VAPID_SUBJECT '$subject'",
  ({ publicUrl, subject, sub }) => {
    configureVapid();
    vi.stubEnv("VAPID_SUBJECT", subject);
    vi.stubEnv("UNC_PUBLIC_URL", publicUrl);
    const details = getWebPush()?.generateRequestDetails({
      endpoint: "https://push.example/subscription",
      keys: { p256dh: "", auth: "" },
    });
    const jwt = /^vapid t=([^,]+),/.exec(String(details?.headers.Authorization))?.[1];
    const claims = jwt
      ? (JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString()) as {
          sub: string;
        })
      : null;
    expect(claims?.sub ?? null).toBe(sub);
  },
);
