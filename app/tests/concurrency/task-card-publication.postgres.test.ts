import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { tasks } from "@/server/db/schema";
import {
  cancelTaskCardMutation,
  commitTaskCardMutation,
  lockTaskCardMutation,
} from "@/server/task-state/card-publication";
import { registerTaskCardDelete } from "@/server/task-state/card-cursor";
import { insertTodoWithSeq } from "@/server/engine/todo-create";
import { taskRouter } from "@/server/trpc/routers/task";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  insertTaskWithBaselineState,
  seedProjectFixture,
  type ProjectFixture,
} from "../helpers/postgres-task-state";

function ctxFor(session: PostgresSession, fixture: ProjectFixture) {
  return {
    db: session.db,
    session: {
      session: {
        id: "card-publication-session",
        userId: fixture.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: fixture.accountId,
      },
      user: {
        id: fixture.userId,
        name: fixture.userId,
        email: `${fixture.userId}@example.com`,
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

describePostgres("transactional task-card publication", () => {
  let env: PostgresTestEnv;
  let session: PostgresSession;
  let fixture: ProjectFixture;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "card-publication", schema: { kind: "app" } });
    session = await env.session("card publication");
    fixture = await seedProjectFixture(session);
    await session.query(
      `INSERT INTO members (id, organization_id, user_id, role, created_at)
       VALUES ($1, $2, $3, 'owner', now())`,
      [`member-${crypto.randomUUID()}`, fixture.accountId, fixture.userId],
    );
  }, 120_000);

  afterAll(async () => env.destroy());

  it("keeps task/todo changes and hard-delete tombstones on the owner commit boundary", async () => {
    const taskId = `card-owner-${crypto.randomUUID()}`;
    await insertTaskWithBaselineState(session, fixture, {
      taskId,
      number: 1,
      slug: "card-owner",
    });

    await expect(
      commitTaskCardMutation(
        session.db,
        {
          taskId,
          projectId: fixture.projectId,
          writerKind: "task",
          signals: [{ tag: "taskChanged" }],
        },
        async (tx) => {
          await tx.update(tasks).set({ title: "rolled back" }).where(eq(tasks.id, taskId));
          throw new Error("crash before commit");
        },
      ),
    ).rejects.toThrow("crash before commit");
    let journal = await session.db.execute(sql`
      SELECT * FROM task_card_changes WHERE project_id = ${fixture.projectId}
    `);
    expect(journal.rows).toHaveLength(0);

    await commitTaskCardMutation(
      session.db,
      {
        taskId,
        projectId: fixture.projectId,
        writerKind: "task",
        signals: [{ tag: "taskChanged" }],
      },
      async (tx) => {
        await tx.update(tasks).set({ title: "committed" }).where(eq(tasks.id, taskId));
      },
    );
    await insertTodoWithSeq(session.db, taskId, {
      id: `todo-${crypto.randomUUID()}`,
      taskId,
      content: "card-affecting owner row",
      createdByAgentId: null,
      kind: "question",
      targetType: "user",
      targetUser: fixture.userId,
    });
    journal = await session.db.execute(sql`
      SELECT card_change_seq, kind FROM task_card_changes
       WHERE project_id = ${fixture.projectId}
       ORDER BY card_change_seq
    `);
    expect(journal.rows.map((row) => row.kind)).toEqual(["upsert", "upsert"]);

    const [beforeDelete] = await session.db
      .select({ seq: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .limit(1);
    await session.db.transaction(async (tx) => {
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for("update");
      registerTaskCardDelete(tx, { projectId: fixture.projectId, taskId });
      await tx.delete(tasks).where(eq(tasks.id, taskId));
    });

    const page = await taskRouter.createCaller(ctxFor(session, fixture)).listCardChanges({
      projectId: fixture.projectId,
      afterCursor: beforeDelete?.seq ?? 0,
    });
    expect(page.items).toEqual([]);
    expect(page.deletedItems).toEqual([{ taskId, cardChangeSeq: page.throughCursor }]);
  }, 120_000);

  it("does not block an unrelated task in the same project before card allocation", async () => {
    const firstTask = await insertTaskWithBaselineState(session, fixture, {
      number: 2,
      slug: "card-contended-first",
    });
    const secondTask = await insertTaskWithBaselineState(session, fixture, {
      number: 3,
      slug: "card-contended-second",
    });
    const first = await env.session("card owner first");
    const second = await env.session("card owner second");
    const firstReserved = barrier();
    const releaseFirst = barrier();

    const firstRun = commitTaskCardMutation(
      first.db,
      {
        taskId: firstTask,
        projectId: fixture.projectId,
        writerKind: "task",
        signals: [{ tag: "taskChanged" }],
      },
      async (tx) => {
        await tx.update(tasks).set({ title: "first committed" }).where(eq(tasks.id, firstTask));
        firstReserved.release();
        await releaseFirst.wait;
      },
    );
    let secondRun: ReturnType<typeof commitTaskCardMutation> | undefined;
    try {
      await Promise.race([
        firstReserved.wait,
        firstRun.then(() => {
          throw new Error("first card writer returned before reservation");
        }),
      ]);
      secondRun = commitTaskCardMutation(
        second.db,
        {
          taskId: secondTask,
          projectId: fixture.projectId,
          writerKind: "task",
          signals: [{ tag: "taskChanged" }],
        },
        (tx) => tx.update(tasks).set({ title: "second committed" }).where(eq(tasks.id, secondTask)),
      );
      await secondRun;
      await env.assertNotBlocked(second);
      expect(await settleState(firstRun)).toBe("pending");
      expect(
        await env.readCommitted("SELECT title FROM tasks WHERE id = $1", [secondTask]),
      ).toEqual([{ title: "second committed" }]);
      releaseFirst.release();
      await firstRun;
      const rows = await env.readCommitted<{
        task_id: string;
        card_change_seq: string;
        journal_count: string;
      }>(
        `SELECT t.id AS task_id, t.card_change_seq::text,
              count(c.card_change_seq)::text AS journal_count
         FROM tasks t
         JOIN task_card_changes c
           ON c.project_id = t.project_id
          AND c.card_change_seq = t.card_change_seq
        WHERE t.id IN ($1, $2)
        GROUP BY t.id, t.card_change_seq
        ORDER BY t.card_change_seq`,
        [firstTask, secondTask],
      );
      expect(rows.map((row) => row.task_id)).toEqual([secondTask, firstTask]);
      expect(rows.map((row) => row.journal_count)).toEqual(["1", "1"]);
      expect(Number(rows[1]?.card_change_seq)).toBeGreaterThan(Number(rows[0]?.card_change_seq));
    } finally {
      releaseFirst.release();
      await Promise.allSettled([firstRun, ...(secondRun ? [secondRun] : [])]);
      await Promise.all([first.end(), second.end()]);
    }
  }, 120_000);

  it("returns an unrecorded reservation without changing card state", async () => {
    const taskId = await insertTaskWithBaselineState(session, fixture, {
      number: 4,
      slug: "card-cancelled-reservation",
    });
    await session.db.transaction(async (tx) => {
      const reservation = await lockTaskCardMutation(tx, {
        projectId: fixture.projectId,
        taskId,
        writerKind: "agent",
      });
      await cancelTaskCardMutation(tx, reservation);
    });
    const [task] = await session.db
      .select({ cardChangeSeq: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, taskId));
    const journal = await session.db.execute(sql`
      SELECT card_change_seq FROM task_card_changes
       WHERE project_id = ${fixture.projectId} AND task_id = ${taskId}
    `);
    expect(task?.cardChangeSeq).toBeNull();
    expect(journal.rows).toEqual([]);
  });
});
