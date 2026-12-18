/**
 * `task.setLabel` and `taskLabel.delete` take the label row, then the task,
 * then the card counter. A third session holds the task row so each race
 * stops at a known point: whichever writer reaches the label first wins, the
 * other waits on the label, and neither deadlocks. The task ends unlabeled
 * with every committed change on its card journal.
 *
 * `task.setOwner` takes the new owner's membership FOR SHARE before the task,
 * so a membership removal that holds the row first makes it wait, then refuse.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { taskRouter } from "@/server/trpc/routers/task";
import { taskLabelRouter } from "@/server/trpc/routers/task-label";
import {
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
        id: "task-label-lock-order",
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

describePostgres("task label lock order", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let fixture: ProjectFixture;
  let taskNumber = 0;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "task-label-lock", schema: { kind: "app" } });
    seed = await env.session("seed");
    fixture = await seedProjectFixture(seed);
    await seed.query(
      `INSERT INTO members (id, organization_id, user_id, role, created_at)
       VALUES ($1, $2, $3, 'owner', now())`,
      [`member-${crypto.randomUUID()}`, fixture.accountId, fixture.userId],
    );
  }, 120_000);

  afterAll(async () => env.destroy());

  async function seedLabelAndTask(labeled: boolean) {
    const labelId = `label-${crypto.randomUUID()}`;
    await seed.query(
      `INSERT INTO task_labels (id, project_id, name, description, position)
       VALUES ($1, $2, $1, 'race', 0)`,
      [labelId, fixture.projectId],
    );
    taskNumber += 1;
    const taskId = await insertTaskWithBaselineState(seed, fixture, {
      number: taskNumber,
      slug: `label-race-${String(taskNumber)}`,
    });
    if (labeled) {
      await seed.query(`UPDATE tasks SET label_id = $1 WHERE id = $2`, [labelId, taskId]);
    }
    return { labelId, taskId };
  }

  async function readTask(taskId: string) {
    const [row] = await env.readCommitted<{ label_id: string | null; journal: string }>(
      `SELECT t.label_id,
              (SELECT count(*) FROM task_card_changes c WHERE c.task_id = t.id)::text AS journal
         FROM tasks t WHERE t.id = $1`,
      [taskId],
    );
    return { labelId: row?.label_id ?? null, journal: Number(row?.journal ?? 0) };
  }

  it("a delete that reaches the label after setLabel waits, then unlabels the task", async () => {
    const { labelId, taskId } = await seedLabelAndTask(false);
    const holder = await env.session("task holder");
    const setter = await env.session("setLabel");
    const deleter = await env.session("delete");
    const before = await readTask(taskId);

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [taskId]);

    // setLabel takes the label FOR SHARE, then waits on the held task row.
    const setRun = taskRouter
      .createCaller(ctxFor(setter, fixture))
      .setLabel({ projectId: fixture.projectId, taskId, labelId });
    await env.waitUntilBlocked(setter);
    // delete waits on setLabel's share lock before it reads any member.
    const deleteRun = taskLabelRouter
      .createCaller(ctxFor(deleter, fixture))
      .delete({ projectId: fixture.projectId, id: labelId });
    await env.waitUntilBlocked(deleter);
    expect(await settleState(deleteRun)).toBe("pending");

    await holder.query("COMMIT");
    expect(await setRun).toEqual({ changed: true });
    expect(await deleteRun).toEqual({ ok: true, unlabeledTaskIds: [taskId] });

    const after = await readTask(taskId);
    expect(after.labelId).toBeNull();
    expect(after.journal).toBe(before.journal + 2);
    expect(await env.readCommitted(`SELECT id FROM task_labels WHERE id = $1`, [labelId])).toEqual(
      [],
    );
    await Promise.all([holder.end(), setter.end(), deleter.end()]);
  }, 120_000);

  it("a setLabel that reaches the label after delete waits, then finds it gone", async () => {
    const { labelId, taskId } = await seedLabelAndTask(true);
    const holder = await env.session("task holder");
    const setter = await env.session("setLabel");
    const deleter = await env.session("delete");
    const before = await readTask(taskId);

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [taskId]);

    // delete holds the label FOR UPDATE and waits on the member row.
    const deleteRun = taskLabelRouter
      .createCaller(ctxFor(deleter, fixture))
      .delete({ projectId: fixture.projectId, id: labelId });
    await env.waitUntilBlocked(deleter);
    const setRun = taskRouter
      .createCaller(ctxFor(setter, fixture))
      .setLabel({ projectId: fixture.projectId, taskId, labelId, leaveUpNext: true });
    await env.waitUntilBlocked(setter);

    // The setter can reject before the delete resolves, so its handler is
    // attached here. Awaited later, the rejection is unhandled in between.
    const setRejected = expect(setRun).rejects.toMatchObject({ code: "NOT_FOUND" });
    await holder.query("COMMIT");
    expect(await deleteRun).toEqual({ ok: true, unlabeledTaskIds: [taskId] });
    await setRejected;

    const after = await readTask(taskId);
    expect(after.labelId).toBeNull();
    expect(after.journal).toBe(before.journal + 1);
    await Promise.all([holder.end(), setter.end(), deleter.end()]);
  }, 120_000);

  it("a setOwner that reaches a membership being removed waits, then refuses the new owner", async () => {
    taskNumber += 1;
    const taskId = await insertTaskWithBaselineState(seed, fixture, {
      number: taskNumber,
      slug: `owner-race-${String(taskNumber)}`,
    });
    const peerId = `peer-${crypto.randomUUID()}`;
    const memberId = `member-${peerId}`;
    await seed.query(`INSERT INTO users (id, name, email) VALUES ($1, $1, $2)`, [
      peerId,
      `${peerId}@example.com`,
    ]);
    await seed.query(
      `INSERT INTO members (id, organization_id, user_id, role, created_at)
       VALUES ($1, $2, $3, 'member', now())`,
      [memberId, fixture.accountId, peerId],
    );
    const remover = await env.session("member removal");
    const setter = await env.session("setOwner");

    await remover.query("BEGIN");
    await remover.query("SELECT id FROM members WHERE id = $1 FOR UPDATE", [memberId]);
    const setRun = taskRouter
      .createCaller(ctxFor(setter, fixture))
      .setOwner({ projectId: fixture.projectId, taskId, userId: peerId });
    await env.waitUntilBlocked(setter);
    const setRejected = expect(setRun).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await remover.query("DELETE FROM members WHERE id = $1", [memberId]);
    await remover.query("COMMIT");
    await setRejected;

    expect(
      await env.readCommitted<{ created_by: string }>(
        `SELECT created_by FROM tasks WHERE id = $1`,
        [taskId],
      ),
    ).toEqual([{ created_by: fixture.userId }]);
    await Promise.all([remover.end(), setter.end()]);
  }, 120_000);
});
