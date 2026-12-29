/**
 * The review notification rechecks readiness under the task row lock it shares
 * with `openRound`. A Result validation round committed while the notifier
 * waits for that lock must stop the claim, even though the notifier's unlocked
 * pre-check saw no round.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { tasks, taskStates } from "@/server/db/schema";
import { maybeNotifyTaskReview } from "@/server/engine/review-notify";
import { REVIEW_RELEASE_GRACE_MS } from "@/server/task-state/review-release-grace";
import type { AppDb } from "@/server/db/client";
import { seedSubmittedResult } from "../helpers/result-fixtures";
import { scaffoldTask } from "../helpers/fixtures";
import { ensureDeliverableReviewFixture } from "../helpers/task-review-state";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

/** A no-CI review task whose dwell has elapsed: ready unless a round appears. */
async function seedReadyReviewTask(db: AppDb) {
  const seed = await scaffoldTask(db, {
    repository: false,
    taskStatus: "running",
    coordinatorState: "idle",
  });
  const result = await seedSubmittedResult(db, seed.taskId, "readiness race");
  const review = await ensureDeliverableReviewFixture(db, seed.taskId);
  if (!review.eligible) throw new Error("review fixture did not enter deliverable assessment");
  await db
    .update(taskStates)
    .set({ phaseChangedAt: new Date(Date.now() - REVIEW_RELEASE_GRACE_MS - 60_000) })
    .where(eq(taskStates.taskId, seed.taskId));
  return { ...seed, ...result };
}

describePostgres("review notification readiness vs Result validation admission", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let notifier: PostgresSession;
  let blocker: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "review_notify", schema: { kind: "app" } });
    seeder = await env.session("seeder");
    notifier = await env.session("notifier");
    blocker = await env.session("blocker");
  }, 180_000);
  afterAll(async () => {
    await env.destroy();
  });

  it("checks a not-ready scheduled review while its task is held", async () => {
    const { runReviewNotificationJob } = await import("@/server/engine/review-notify");
    const f = await seedReadyReviewTask(seeder.db);
    const token = crypto.randomUUID();
    const [clock] = await seeder.query<{ at: Date }>("SELECT clock_timestamp() AS at");
    if (!clock) throw Error("missing database clock");
    await seeder.db
      .update(tasks)
      .set({
        reviewNotifyClaimToken: token,
        reviewNotifyClaimUntil: new Date(clock.at.getTime() + 60_000),
      })
      .where(eq(tasks.id, f.taskId));
    await seeder.db
      .update(taskStates)
      .set({ phaseChangedAt: clock.at })
      .where(eq(taskStates.taskId, f.taskId));

    await blocker.query("BEGIN");
    try {
      await blocker.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [f.taskId]);
      await notifier.query("SET lock_timeout = '1s'");
      expect(
        await runReviewNotificationJob(
          notifier.db,
          { id: f.taskId, reviewNotifyClaimToken: token },
          clock.at,
          true,
        ),
      ).toEqual(new Date(clock.at.getTime() + REVIEW_RELEASE_GRACE_MS));
      expect(
        await env.readCommitted("SELECT id FROM user_notifications WHERE task_id=$1", [f.taskId]),
      ).toEqual([]);
    } finally {
      await blocker.query("ROLLBACK");
      await notifier.query("RESET lock_timeout");
    }
  });

  it.each([
    ["a round committed under the lock holds the claim", true],
    ["no round lets the waiting claim notify", false],
  ] as const)("%s", async (_name, openRound) => {
    const f = await seedReadyReviewTask(seeder.db);
    const token = crypto.randomUUID();
    const [now] = await seeder.query<{ at: Date }>("SELECT clock_timestamp() AS at");
    if (!now) throw Error("missing database clock");
    await seeder.db
      .update(tasks)
      .set({
        reviewNotifyClaimToken: token,
        reviewNotifyClaimUntil: new Date(now.at.getTime() + 60_000),
      })
      .where(eq(tasks.id, f.taskId));

    await blocker.query("BEGIN");
    let notify: Promise<boolean>;
    try {
      // Gate the coverage prefix before the notifier's nonwaiting task lock.
      await blocker.query("SELECT id FROM accounts WHERE id=$1 FOR UPDATE", [f.accountId]);
      await blocker.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.taskId]);
      if (openRound) {
        await blocker.query(
          `INSERT INTO validation_rounds (id, project_id, task_id, target_kind, result_id, attempt_id, status)
           VALUES ($1, $2, $3, 'result', $4, $5, 'running')`,
          [crypto.randomUUID(), f.projectId, f.taskId, f.resultId, f.attemptId],
        );
      }
      notify = maybeNotifyTaskReview(notifier.db, f.taskId, now.at, {
        claimToken: token,
        machine: true,
      });
      expect(await env.waitUntilBlocked(notifier, { operation: notify })).toContain(blocker.pid);
    } finally {
      await blocker.query("COMMIT");
    }
    const notified = await notify;

    const cards = await env.readCommitted(
      "SELECT id FROM user_notifications WHERE task_id = $1 AND category = 'taskReview'",
      [f.taskId],
    );
    const [task] = await env.readCommitted<{ ci_green_notified_at: Date | null }>(
      "SELECT ci_green_notified_at FROM tasks WHERE id = $1",
      [f.taskId],
    );
    expect(notified).toBe(!openRound);
    expect(cards).toHaveLength(openRound ? 0 : 1);
    expect(task?.ci_green_notified_at != null).toBe(!openRound);
  });
});
