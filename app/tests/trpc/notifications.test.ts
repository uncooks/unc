import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { getAuth } from "@/server/auth/auth";
import { members } from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";
import {
  notificationRow,
  raiseTestNotification,
  type NotificationFixture,
} from "../helpers/notifications";

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let caller: ReturnType<typeof appRouter.createCaller>;
let own: NotificationFixture;
let other: NotificationFixture;
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  const auth = await getAuth();
  const a = await signUpAndCreateOrganization({
    auth,
    email: "notification-a@test.local",
    password: "password12345",
    handle: "notification-a",
    organizationHandle: "notification-a",
  });
  const b = await signUpAndCreateOrganization({
    auth,
    email: "notification-b@test.local",
    password: "password12345",
    handle: "notification-b",
    organizationHandle: "notification-b",
  });
  own = await scaffoldTask(db, {
    userId: a.userId,
    accountId: a.organizationId,
    withWorker: false,
  });
  other = await scaffoldTask(db, {
    userId: b.userId,
    accountId: b.organizationId,
    withWorker: false,
  });
  const ctx = await createTRPCContext(a.headers);
  ctx.db = db;
  caller = appRouter.createCaller(ctx);
});
afterEach(async () => {
  await destroyTestDatabase(pglite);
});

describe("notifications router authorization", () => {
  it("rejects unauthenticated list and all ack procedures", async () => {
    const ctx = await createTRPCContext(new Headers());
    ctx.db = db;
    const anonymous = appRouter.createCaller(ctx);
    for (const request of [
      anonymous.notifications.list(),
      anonymous.notifications.ack({ taskId: own.taskId }),
      anonymous.notifications.ackById({ notificationId: "foreign" }),
      anonymous.notifications.ackAll(),
    ])
      await expect(request).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("lists per-account snapshots including empty accounts and only the session user's cards", async () => {
    await db.insert(members).values({
      id: ulid(),
      userId: own.userId,
      organizationId: other.accountId,
      role: "member",
      createdAt: new Date(),
    });
    const n = await raiseTestNotification(db, own);
    await raiseTestNotification(db, own, { userId: other.userId });
    const stranger = await raiseTestNotification(db, other);
    const result = await caller.notifications.list();
    expect(result.issuedAt).toBeInstanceOf(Date);
    expect(result.accountIds.sort()).toEqual([own.accountId, other.accountId].sort());
    expect(result.accounts).toHaveLength(2);
    for (const snapshot of result.accounts) {
      expect(snapshot.issuedAt).toBeInstanceOf(Date);
      expect(snapshot.issuedAt.getTime()).toBeGreaterThanOrEqual(result.issuedAt.getTime());
    }
    expect(result.accounts.find((s) => s.accountId === own.accountId)?.cards).toEqual([
      expect.objectContaining({
        id: n.id,
        taskNumber: own.taskNumber,
        taskTitle: own.taskTitle,
      }),
    ]);
    expect(
      result.accounts.find((s) => s.accountId === own.accountId)?.cards[0]?.createdAt,
    ).toBeInstanceOf(Date);
    expect(result.accounts.find((s) => s.accountId === other.accountId)?.cards).toEqual([]);
    expect(result.accounts.flatMap((s) => s.cards).map((card) => card.id)).not.toContain(
      stranger.id,
    );
    await db.delete(members).where(eq(members.organizationId, other.accountId));
    expect((await caller.notifications.list()).accountIds).toEqual([own.accountId]);
  });

  it("foreign task and notification ids succeed without clearing someone else's row", async () => {
    const foreign = await raiseTestNotification(db, other);
    expect(await caller.notifications.ack({ taskId: other.taskId })).toEqual({ ok: true });
    expect(await caller.notifications.ackById({ notificationId: foreign.id })).toEqual({
      ok: true,
    });
    expect(await caller.notifications.ackById({ notificationId: "missing" })).toEqual({ ok: true });
    expect((await notificationRow(db, foreign.id)).state).toBe("pending");
    expect((await caller.notifications.list()).accountIds).not.toContain(other.accountId);
  });

  it("ackAll closes all the caller's accounts and leaves the other user pending", async () => {
    await db.insert(members).values({
      id: ulid(),
      userId: own.userId,
      organizationId: other.accountId,
      role: "member",
      createdAt: new Date(),
    });
    const first = await raiseTestNotification(db, own);
    const second = await raiseTestNotification(db, other, { userId: own.userId });
    const stranger = await raiseTestNotification(db, other);
    expect(await caller.notifications.ackAll()).toEqual({ ok: true });
    for (const id of [first.id, second.id])
      expect((await notificationRow(db, id)).state).toBe("acked");
    expect((await notificationRow(db, stranger.id)).state).toBe("pending");
    expect((await caller.notifications.list()).accounts.every((s) => s.cards.length === 0)).toBe(
      true,
    );
  });

  it("old notification id acks a replacement and every severity of the task", async () => {
    const old = await raiseTestNotification(db, own);
    await caller.notifications.ack({ taskId: own.taskId });
    const fresh = await raiseTestNotification(db, own);
    const amber = await raiseTestNotification(db, own, { category: "question" });
    expect(fresh.id).not.toBe(old.id);
    await caller.notifications.ackById({ notificationId: old.id });
    for (const id of [fresh.id, amber.id])
      expect((await notificationRow(db, id)).state).toBe("acked");
  });

  it("refuses empty ids and extra targeting fields", async () => {
    await expect(caller.notifications.ack({ taskId: "" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(caller.notifications.ackById({ notificationId: "" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    const forged = { taskId: other.taskId, userId: other.userId };
    await expect(caller.notifications.ack(forged)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});
