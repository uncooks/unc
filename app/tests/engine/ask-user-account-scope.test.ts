import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { describe, expect, it } from "vitest";
import { members, todos, users, userNotifications, taskEffects } from "@/server/db/schema";
import { expectProducedNotification } from "../helpers/notifications";
import { mcpAskUser } from "@/server/engine/todo-create";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";

/** Add a user with an explicit handle and make them a member of `accountId`. */
async function addMember(
  db: TestDb,
  args: { accountId: string; name: string; email: string },
): Promise<string> {
  const userId = ulid();
  await db.insert(users).values({ id: userId, name: args.name, email: args.email });
  await db.insert(members).values({
    id: ulid(),
    organizationId: args.accountId,
    userId,
    role: "member",
    createdAt: new Date(),
  });
  return userId;
}

describe("ask_user target resolution is account-scoped", () => {
  /**
   * The regression this whole thing exists for: `users.name` is not unique, and
   * the old resolver was `where(eq(users.name, handle)).limit(1)` with no
   * account join. Two tenants with an `joe` meant an arbitrary one won — and
   * `notifyUser` then web-pushed the question to that stranger.
   */
  it("producer matrix: todo-create question, resolves two same-named users in different accounts to the right one", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // Account A is created FIRST so its `joe` is the row a `limit(1)` with
      // no ordering is most likely to pick — the test would pass by luck
      // otherwise.
      const other = await scaffoldTask(db, { withWorker: false, taskSlug: "other", taskNumber: 1 });
      const otherJoe = await addMember(db, {
        accountId: other.accountId,
        name: "joe",
        email: "joe@other.example",
      });

      const mine = await scaffoldTask(db, { withWorker: false, taskSlug: "mine", taskNumber: 2 });
      const myJoe = await addMember(db, {
        accountId: mine.accountId,
        name: "joe",
        email: "joe@mine.example",
      });

      const session = buildMcpSession(mine, "coordinator");
      const { todoId } = await mcpAskUser(db, session, {
        user: "user_joe",
        questions: [{ content: "who owns pricing?" }],
      });

      const [todo] = await db.select().from(todos).where(eq(todos.id, todoId)).limit(1);
      expect(todo?.targetUser).toBe("joe");
      // The id column is what W8/W9 route on — the handle alone would force a
      // second non-unique resolution downstream.
      expect(todo?.targetUserId).toBe(myJoe);
      expect(todo?.targetUserId).not.toBe(otherJoe);

      // And the push went to the right person, not the other tenant's.
      const cards = await db
        .select()
        .from(userNotifications)
        .where(eq(userNotifications.taskId, mine.taskId));
      expect(cards).toHaveLength(1);
      await expectProducedNotification(
        db,
        { ...mine, userId: myJoe },
        "question",
        `todo:${todoId}`,
      );
      expect(cards[0]).toMatchObject({
        userId: myJoe,
        accountId: mine.accountId,
        subjectRef: `todo:${todoId}`,
        category: "question",
      });
      expect(
        await db.select().from(taskEffects).where(eq(taskEffects.effectKind, "web_push")),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("errors instead of guessing when two members of the SAME account share a handle", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      await addMember(db, { accountId: s.accountId, name: "sam", email: "sam1@x.example" });
      await addMember(db, { accountId: s.accountId, name: "sam", email: "sam2@x.example" });

      const session = buildMcpSession(s, "coordinator");
      await expect(
        mcpAskUser(db, session, { user: "user_sam", questions: [{ content: "?" }] }),
      ).rejects.toThrow(/ambiguous user handle/);
      expect(await db.select().from(userNotifications)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("prefers the task creator when the ambiguous handle is theirs", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      // The scaffold's creator is named `testuser`; give a second member the
      // same handle so the creator tiebreak is the only thing that can resolve it.
      const impostor = await addMember(db, {
        accountId: s.accountId,
        name: "testuser",
        email: "impostor@x.example",
      });

      const session = buildMcpSession(s, "coordinator");
      const { todoId } = await mcpAskUser(db, session, {
        user: "user_testuser",
        questions: [{ content: "?" }],
      });
      const [todo] = await db.select().from(todos).where(eq(todos.id, todoId)).limit(1);
      expect(todo?.targetUserId).toBe(s.userId);
      expect(todo?.targetUserId).not.toBe(impostor);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a handle that exists only in another account", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const other = await scaffoldTask(db, { withWorker: false, taskSlug: "o", taskNumber: 1 });
      await addMember(db, {
        accountId: other.accountId,
        name: "outsider",
        email: "outsider@other.example",
      });
      const mine = await scaffoldTask(db, { withWorker: false, taskSlug: "m", taskNumber: 2 });

      const session = buildMcpSession(mine, "coordinator");
      await expect(
        mcpAskUser(db, session, { user: "user_outsider", questions: [{ content: "?" }] }),
      ).rejects.toThrow(/user not found/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
