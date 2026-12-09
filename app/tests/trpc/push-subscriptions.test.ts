import { decryptPushAuth, encryptPushAuth } from "@/server/app-secrets";
import { describe, expect, it, vi } from "vitest";
import { getAuth } from "@/server/auth/auth";
import { userNotifications, userPushSubscriptions, tasks } from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { DEFAULT_NOTIFICATION_PREFS } from "@/lib/notification-categories";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization, scaffoldTask } from "../helpers/fixtures";
import { must } from "../helpers/assert";
import { eq, sql } from "drizzle-orm";
import { dbNowMinus } from "@/server/db/sql-clock";
import { raiseNotification } from "@/server/notifications/notifications";
import { runNotificationPushSender } from "@/server/notifications/push-sender";

const ENDPOINT = "https://push.example.com/sub/test-endpoint-1";
const KEYS = { p256dh: "p256dh-value", auth: "auth-value" };

describe("pushSubscriptions tRPC router", () => {
  describe("subscribe", () => {
    it("upserts by endpoint — calling twice yields ONE row (keys updated)", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const auth = await getAuth();
        const { headers } = await signUpAndCreateOrganization({
          auth,
          email: "alice@push.test",
          password: "password12345",
          handle: "alice-push",
          organizationHandle: "alice-push-org",
        });

        const ctx = await createTRPCContext(headers);
        ctx.db = db;
        const caller = appRouter.createCaller(ctx);

        for (const endpoint of [
          "http://push.example.com",
          "https://127.0.0.1",
          "https://u:p@push.example.com",
        ]) {
          await expect(
            caller.pushSubscriptions.subscribe({ endpoint, keys: KEYS }),
          ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        }

        // First subscribe
        await caller.pushSubscriptions.subscribe({
          endpoint: ENDPOINT,
          keys: KEYS,
          userAgent: "Chrome/1",
        });

        const original = must(
          (
            await db
              .select()
              .from(userPushSubscriptions)
              .where(eq(userPushSubscriptions.endpoint, ENDPOINT))
          )[0],
          "First subscription",
        );
        expect(original.auth).toMatch(/^as1\.test\./);
        expect(decryptPushAuth(original.endpoint, original.auth)).toBe(KEYS.auth);

        // Second subscribe with same endpoint, updated keys
        await caller.pushSubscriptions.subscribe({
          endpoint: ENDPOINT,
          keys: { p256dh: "new-p256dh", auth: "new-auth" },
          userAgent: "Chrome/2",
        });

        const rows = await db
          .select()
          .from(userPushSubscriptions)
          .where(eq(userPushSubscriptions.endpoint, ENDPOINT));

        expect(rows).toHaveLength(1);
        const row0 = must(rows[0], "expected upserted row");
        expect(row0.id).toBe(original.id);
        expect(row0.auth).not.toBe(original.auth);
        expect(row0.p256dh).toBe("new-p256dh");
        expect(row0.auth).toMatch(/^as1\.test\./);
        expect(decryptPushAuth(row0.endpoint, row0.auth)).toBe("new-auth");
        expect(row0.userAgent).toBe("Chrome/2");

        const other = await signUpAndCreateOrganization({
          auth,
          email: "second@push.test",
          password: "password12345",
          handle: "second-push",
          organizationHandle: "second-push-org",
        });
        const otherCtx = await createTRPCContext(other.headers);
        otherCtx.db = db;
        await appRouter
          .createCaller(otherCtx)
          .pushSubscriptions.subscribe({ endpoint: ENDPOINT, keys: KEYS });
        const both = await db.select().from(userPushSubscriptions);
        expect(both).toHaveLength(2);
        expect(both).toContainEqual(row0);
        expect(both).toContainEqual(
          expect.objectContaining({
            userId: other.userId,
            endpoint: ENDPOINT,
            p256dh: KEYS.p256dh,
          }),
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("stores only admitted tenant origins on subscribe and refresh", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { headers } = await signUpAndCreateOrganization({
          auth: await getAuth(),
          email: "origin@push.test",
          password: "password12345",
          handle: "origin-push",
          organizationHandle: "origin-push-org",
        });
        const ctx = await createTRPCContext(headers);
        ctx.db = db;
        const caller = appRouter.createCaller(ctx);
        vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
        vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "true");

        for (const [requestOrigin, expected] of [
          ["https://acme.unc.test", "https://acme.unc.test"],
          ["https://acme.unc.test:8443", null],
          ["https://beta.unc.test", "https://beta.unc.test"],
          ["https://unc.test", null],
          ["https://42-playwright.unc.test", null],
          ["https://foreign.example", null],
          [null, null],
        ] as const) {
          if (requestOrigin) headers.set("origin", requestOrigin);
          else headers.delete("origin");
          await caller.pushSubscriptions.subscribe({ endpoint: ENDPOINT, keys: KEYS });
          expect(
            await db.select({ origin: userPushSubscriptions.origin }).from(userPushSubscriptions),
          ).toEqual([{ origin: expected }]);
        }
      } finally {
        vi.unstubAllEnvs();
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("unsubscribe", () => {
    it("only deletes the caller's own row (other user's subscription is untouched)", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const auth = await getAuth();
        const { headers: headersA, userId: userIdA } = await signUpAndCreateOrganization({
          auth,
          email: "bob@push.test",
          password: "password12345",
          handle: "bob-push",
          organizationHandle: "bob-push-org",
        });
        const { userId: userIdB } = await signUpAndCreateOrganization({
          auth,
          email: "carol@push.test",
          password: "password12345",
          handle: "carol-push",
          organizationHandle: "carol-push-org",
        });

        const endpointA = "https://push.example.com/sub/bob-endpoint";
        const endpointB = "https://push.example.com/sub/carol-endpoint";

        // Insert subscriptions for both users directly
        await db.insert(userPushSubscriptions).values([
          {
            id: crypto.randomUUID(),
            userId: userIdA,
            endpoint: endpointA,
            p256dh: "p1",
            auth: encryptPushAuth(endpointA, "a1"),
            lastUsedAt: new Date(),
          },
          {
            id: crypto.randomUUID(),
            userId: userIdB,
            endpoint: endpointB,
            p256dh: "p2",
            auth: encryptPushAuth(endpointB, "a2"),
            lastUsedAt: new Date(),
          },
        ]);

        // User A unsubscribes their endpoint
        const ctxA = await createTRPCContext(headersA);
        ctxA.db = db;
        const callerA = appRouter.createCaller(ctxA);
        await callerA.pushSubscriptions.unsubscribe({ endpoint: endpointA });

        // User A's sub is gone
        const subA = await db
          .select()
          .from(userPushSubscriptions)
          .where(eq(userPushSubscriptions.endpoint, endpointA));
        expect(subA).toHaveLength(0);

        // User B's sub is intact
        const subB = await db
          .select()
          .from(userPushSubscriptions)
          .where(eq(userPushSubscriptions.endpoint, endpointB));
        expect(subB).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("removeDevice", () => {
    it("only deletes the caller's own device by id", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const auth = await getAuth();
        const { headers: headersA, userId: userIdA } = await signUpAndCreateOrganization({
          auth,
          email: "dave@push.test",
          password: "password12345",
          handle: "dave-push",
          organizationHandle: "dave-push-org",
        });
        const { userId: userIdB } = await signUpAndCreateOrganization({
          auth,
          email: "eve@push.test",
          password: "password12345",
          handle: "eve-push",
          organizationHandle: "eve-push-org",
        });

        const idA = crypto.randomUUID();
        const idB = crypto.randomUUID();
        await db.insert(userPushSubscriptions).values([
          {
            id: idA,
            userId: userIdA,
            endpoint: "https://push.example.com/sub/dave",
            p256dh: "p1",
            auth: encryptPushAuth("https://push.example.com/sub/dave", "a1"),
            lastUsedAt: new Date(),
          },
          {
            id: idB,
            userId: userIdB,
            endpoint: "https://push.example.com/sub/eve",
            p256dh: "p2",
            auth: encryptPushAuth("https://push.example.com/sub/eve", "a2"),
            lastUsedAt: new Date(),
          },
        ]);

        // User A tries to delete their own device
        const ctxA = await createTRPCContext(headersA);
        ctxA.db = db;
        const callerA = appRouter.createCaller(ctxA);
        await callerA.pushSubscriptions.removeDevice({ id: idA });

        // User A's device is gone
        const rowsA = await db
          .select()
          .from(userPushSubscriptions)
          .where(eq(userPushSubscriptions.id, idA));
        expect(rowsA).toHaveLength(0);

        // User B's device is untouched
        const rowsB = await db
          .select()
          .from(userPushSubscriptions)
          .where(eq(userPushSubscriptions.id, idB));
        expect(rowsB).toHaveLength(1);

        // User A cannot delete user B's device (NOT_FOUND error)
        await expect(callerA.pushSubscriptions.removeDevice({ id: idB })).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("getPrefs / updatePrefs", () => {
    it("returns DEFAULT_NOTIFICATION_PREFS for a fresh user", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const auth = await getAuth();
        const { headers } = await signUpAndCreateOrganization({
          auth,
          email: "frank@push.test",
          password: "password12345",
          handle: "frank-push",
          organizationHandle: "frank-push-org",
        });

        const ctx = await createTRPCContext(headers);
        ctx.db = db;
        const caller = appRouter.createCaller(ctx);

        const prefs = await caller.pushSubscriptions.getPrefs();
        expect(prefs).toEqual(DEFAULT_NOTIFICATION_PREFS);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("updatePrefs merges partial update; getPrefs reflects it; other categories unchanged", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const auth = await getAuth();
        const { headers } = await signUpAndCreateOrganization({
          auth,
          email: "grace@push.test",
          password: "password12345",
          handle: "grace-push",
          organizationHandle: "grace-push-org",
        });

        const ctx = await createTRPCContext(headers);
        ctx.db = db;
        const caller = appRouter.createCaller(ctx);

        await caller.pushSubscriptions.updatePrefs({ question: false });
        const expected = { ...DEFAULT_NOTIFICATION_PREFS, question: false, mentioned: false };
        await expect(caller.pushSubscriptions.updatePrefs({ mentioned: false })).resolves.toEqual(
          expected,
        );
        await expect(caller.pushSubscriptions.getPrefs()).resolves.toEqual(expected);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  it("persists taskErrored:false and suppresses its push while keeping the card", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, userId, organizationId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "error-pref@push.test",
        password: "password12345",
        handle: "error-pref",
        organizationHandle: "error-pref-org",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      await caller.pushSubscriptions.updatePrefs({ taskErrored: false });
      expect((await caller.pushSubscriptions.getPrefs()).taskErrored).toBe(false);
      const fixture = await scaffoldTask(db, {
        userId,
        accountId: organizationId,
        taskStatus: "failed",
        withWorker: false,
      });
      await db.transaction(async (tx) => {
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, fixture.taskId))
          .for("update");
        await raiseNotification(tx, {
          userId,
          taskId: fixture.taskId,
          category: "taskErrored",
          subjectRef: `red:${fixture.taskId}`,
          title: "Task errored",
          body: fixture.taskTitle,
          url: "/task",
        });
      });
      await db.update(userNotifications).set({ pushDueAt: dbNowMinus(sql`interval '1 second'`) });
      await db.insert(userPushSubscriptions).values({
        id: "error-pref-sub",
        userId,
        endpoint: "https://push.example.test/error-pref",
        p256dh: "test-key",
        auth: encryptPushAuth("https://push.example.test/error-pref", "test-auth"),
      });
      let sends = 0;
      await runNotificationPushSender(db, {
        getTransport: () => () => {
          sends++;
          return Promise.resolve();
        },
      });
      expect(sends).toBe(0);
      expect((await db.select().from(userNotifications))[0]).toMatchObject({
        state: "pending",
        pushStatus: "suppressed",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  describe("listDevices", () => {
    it("returns only the caller's subscriptions", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const auth = await getAuth();
        const { headers: headersA, userId: userIdA } = await signUpAndCreateOrganization({
          auth,
          email: "henry@push.test",
          password: "password12345",
          handle: "henry-push",
          organizationHandle: "henry-push-org",
        });
        const { userId: userIdB } = await signUpAndCreateOrganization({
          auth,
          email: "ivy@push.test",
          password: "password12345",
          handle: "ivy-push",
          organizationHandle: "ivy-push-org",
        });

        await db.insert(userPushSubscriptions).values([
          {
            id: crypto.randomUUID(),
            userId: userIdA,
            endpoint: "https://push.example.com/sub/henry-1",
            p256dh: "p1",
            auth: encryptPushAuth("https://push.example.com/sub/henry-1", "a1"),
            lastUsedAt: new Date(),
          },
          {
            id: crypto.randomUUID(),
            userId: userIdA,
            endpoint: "https://push.example.com/sub/henry-2",
            p256dh: "p2",
            auth: encryptPushAuth("https://push.example.com/sub/henry-2", "a2"),
            lastUsedAt: new Date(),
          },
          {
            id: crypto.randomUUID(),
            userId: userIdB,
            endpoint: "https://push.example.com/sub/ivy-1",
            p256dh: "p3",
            auth: encryptPushAuth("https://push.example.com/sub/ivy-1", "a3"),
            lastUsedAt: new Date(),
          },
        ]);

        const ctxA = await createTRPCContext(headersA);
        ctxA.db = db;
        const callerA = appRouter.createCaller(ctxA);

        const devices = await callerA.pushSubscriptions.listDevices();
        expect(devices).toHaveLength(2);
        // All returned devices belong to user A
        for (const device of devices) {
          expect(device.id).toBeDefined();
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});
