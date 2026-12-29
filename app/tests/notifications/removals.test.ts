import { createRemoteDeletion } from "@/server/engine/remote-deletion";
import { repositoryDeletionOwner } from "@/server/engine/repository-deletion";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { members, tasks, userNotifications } from "@/server/db/schema";
import { memberRouter } from "@/server/trpc/routers/member";
import { publishUserSignalToUser } from "@/server/ui/user-hub";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { notificationRow, raiseTestNotification } from "../helpers/notifications";

vi.mock("@/server/ui/user-hub", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/ui/user-hub")>()),
  publishUserSignalToUser: vi.fn(() => Promise.resolve()),
}));
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  vi.mocked(publishUserSignalToUser).mockClear();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await destroyTestDatabase(pglite);
});
function caller(f: ScaffoldResult) {
  const now = new Date();
  return memberRouter.createCaller({
    db,
    session: {
      session: {
        id: "notification-member-session",
        userId: f.userId,
        token: "test",
        expiresAt: new Date(now.getTime() + 86400_000),
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: f.accountId,
      },
      user: {
        id: f.userId,
        name: "testuser",
        email: "test@test.local",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  });
}

describe("notification removal writers", () => {
  it("project deletion cascades cards and publishes the committed empty snapshot once per recipient", async () => {
    const deleted = await scaffoldTask(db, { withoutCheckout: true, withWorker: false });
    const retained = await scaffoldTask(db, {
      withWorker: false,
      accountId: deleted.accountId,
      userId: deleted.userId,
    });
    const other = await scaffoldTask(db, { withWorker: false });
    const card = await raiseTestNotification(db, deleted);
    await raiseTestNotification(db, deleted, { category: "question" });
    const foreign = await raiseTestNotification(db, deleted, { userId: other.userId });
    const surviving = await raiseTestNotification(db, retained);
    const publishedAfterDelete: boolean[] = [];
    vi.mocked(publishUserSignalToUser).mockImplementation(
      async (connection, _account, _user, signal) => {
        if (signal.type === "notificationsChanged")
          publishedAfterDelete.push(
            (await connection.select().from(tasks).where(eq(tasks.id, deleted.taskId))).length ===
              0,
          );
      },
    );
    await createRemoteDeletion(db, repositoryDeletionOwner(db)).remove({
      target: { kind: "project", accountId: deleted.accountId, projectId: deleted.projectId },
      actorUserId: deleted.userId,
      forceAbandonSlackCanvases: false,
      forceAbandonSlackTokens: false,
    });
    expect(
      await db.select().from(userNotifications).where(eq(userNotifications.id, card.id)),
    ).toEqual([]);
    expect(
      await db.select().from(userNotifications).where(eq(userNotifications.id, foreign.id)),
    ).toEqual([]);
    expect((await notificationRow(db, surviving.id)).state).toBe("pending");
    const frames = vi
      .mocked(publishUserSignalToUser)
      .mock.calls.filter(([, , , signal]) => signal.type === "notificationsChanged");
    expect(frames).toHaveLength(2);
    expect(publishedAfterDelete).toEqual([true, true]);
    for (const [, accountId, userId, signal] of frames) {
      expect(accountId).toBe(deleted.accountId);
      if (signal.type !== "notificationsChanged") throw new Error("notification frame missing");
      expect(signal.cards.map((row) => row.id)).toEqual(
        userId === deleted.userId ? [surviving.id] : [],
      );
    }
  });

  it("member removal resolves only that user's account cards, preserving other members and accounts", async () => {
    const owner = await scaffoldTask(db, { withWorker: false });
    const removed = await scaffoldTask(db, { withWorker: false });
    const memberId = ulid();
    await db.insert(members).values({
      id: memberId,
      organizationId: owner.accountId,
      userId: removed.userId,
      role: "member",
      createdAt: new Date(),
    });
    const target = await raiseTestNotification(db, owner, { userId: removed.userId });
    const amber = await raiseTestNotification(db, owner, {
      userId: removed.userId,
      category: "question",
    });
    const stillOwner = await raiseTestNotification(db, owner);
    const elsewhere = await raiseTestNotification(db, removed);
    await caller(owner).remove({ accountId: owner.accountId, memberId });
    for (const row of [target, amber])
      expect((await notificationRow(db, row.id)).state).toBe("resolved");
    for (const row of [stillOwner, elsewhere])
      expect((await notificationRow(db, row.id)).state).toBe("pending");
    expect(
      await db
        .select()
        .from(members)
        .where(and(eq(members.id, memberId), eq(members.organizationId, owner.accountId))),
    ).toEqual([]);
    const notificationFrames = vi
      .mocked(publishUserSignalToUser)
      .mock.calls.filter(([, , , signal]) => signal.type === "notificationsChanged");
    expect(notificationFrames).toHaveLength(1);
    expect(notificationFrames[0]?.slice(1, 3)).toEqual([owner.accountId, removed.userId]);
    expect(notificationFrames[0]?.[3]).toMatchObject({ cards: [] });
  });

  it("forbidden membership removal leaves membership and cards pending", async () => {
    const owner = await scaffoldTask(db, { withWorker: false });
    const stranger = await scaffoldTask(db, { withWorker: false });
    const card = await raiseTestNotification(db, owner);
    await expect(
      caller(stranger).remove({ accountId: owner.accountId, memberId: owner.membershipId }),
    ).rejects.toThrow();
    expect((await notificationRow(db, card.id)).state).toBe("pending");
    expect(
      vi
        .mocked(publishUserSignalToUser)
        .mock.calls.filter(([, , , signal]) => signal.type === "notificationsChanged"),
    ).toEqual([]);
  });
});
