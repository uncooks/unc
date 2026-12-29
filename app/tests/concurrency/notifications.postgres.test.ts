import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { dbNow } from "@/server/db/sql-clock";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { setTestDb } from "@/server/db/client";
import {
  agents,
  pendingAgentInputs,
  taskEffects,
  tasks,
  taskStates,
  userNotifications,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { RETIRED_STOP_REASON } from "@/server/db/lifecycle";
import { flushBackgroundWork } from "@/server/engine/background";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { repairTaskNotificationCandidate } from "@/server/notifications/task-condition-reconciliation";
import { DUE_WORK_LEASE_MS, type DueWorkJob } from "@/server/scheduler/due-work";
import {
  createReviewReadyNotificationJob,
  createTaskNotificationConditionsJob,
} from "@/server/scheduler/due-work-jobs";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import { childStatusEffects, scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import { ackTaskNotifications, raiseNotification } from "@/server/notifications/notifications";
import {
  claimDueNotificationPushes,
  sendClaimedNotificationPush,
  type NotificationPushTransport,
} from "@/server/notifications/push-sender";
import { sendDueTestPushes } from "../helpers/notification-push";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { insertTaskWithBaselineState, seedProjectFixture } from "../helpers/postgres-task-state";
import {
  addNotificationSubscription,
  makeNotificationDue,
  notificationInput,
  raiseTestNotification,
  subscribeTestNotifications,
} from "../helpers/notifications";

describePostgres("notification episodes and sender claims", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "notifications", schema: { kind: "app" } });
    seeder = await env.session("notification seeder");
  }, 180_000);
  afterAll(async () => {
    await env.destroy();
  });

  async function fixture() {
    const f = await seedProjectFixture(seeder);
    await seeder.query(
      "INSERT INTO members (id, organization_id, user_id, role, created_at) VALUES ($1, $2, $3, 'owner', now())",
      [`member:${f.accountId}`, f.accountId, f.userId],
    );
    const taskId = await insertTaskWithBaselineState(seeder, f, { number: 1 });
    return { ...f, taskId };
  }

  describe.each(["review", "conditions"] as const)("%s nonblocking due work", (kind) => {
    const at = new Date("2001-01-01T00:00:00.000Z");
    const lapse = new Date(at.getTime() + DUE_WORK_LEASE_MS + 1);

    async function exercise(unchanged: boolean) {
      const f = await scaffoldTask(seeder.db, {
        taskStatus: kind === "review" ? "review" : "running",
        withWorker: false,
      });
      if (kind === "review") {
        // Goals have an eligible silent marker with no external/CI readiness gate.
        await updateTaskPolicy(seeder.db, f.taskId, { kind: "goal" });
        await seeder.db
          .update(tasks)
          .set({
            reviewNotifyDueAt: at,
            ciGreenNotifiedAt: unchanged ? at : null,
          })
          .where(eq(tasks.id, f.taskId));
      } else {
        await seeder.db
          .update(tasks)
          .set({
            conditionCheckDueAt: at,
            redNotifiedAt: unchanged ? null : at,
          })
          .where(eq(tasks.id, f.taskId));
      }
      const queries: string[] = [];
      const actor = await env.session("background notification owner", {
        onQuery: (q) => queries.push(q),
      });
      const holder = await env.session("busy task owner");
      const claimState = async () => {
        const [row] = await seeder.db
          .select({
            token:
              kind === "review" ? tasks.reviewNotifyClaimToken : tasks.conditionCheckClaimToken,
            until:
              kind === "review" ? tasks.reviewNotifyClaimUntil : tasks.conditionCheckClaimUntil,
          })
          .from(tasks)
          .where(eq(tasks.id, f.taskId));
        return row;
      };

      async function run<T extends { row: { id: string } }>(job: DueWorkJob<T>) {
        const claim = (await job.claim(actor.db, { now: at, limit: 100 })).find(
          ({ row }) => row.id === f.taskId,
        );
        if (!claim) throw new Error("task due claim missing");
        const leased = await claimState();
        expect(leased?.token).toBeTruthy();
        expect(leased?.until).toEqual(new Date(lapse.getTime() - 1));
        await holder.query("BEGIN");
        try {
          await holder.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [f.taskId]);
          await actor.query("SET lock_timeout = '1s'");
          queries.length = 0;
          const outcome = await job.run(claim);
          if (unchanged) {
            expect(outcome).toEqual({ next: null });
            expect(queries.some((q) => q.includes("for no key update"))).toBe(false);
          } else {
            expect(outcome).toEqual({ retryable: "task_owner_busy" });
            expect(
              queries.some((q) => q.includes("for no key update") && q.includes("skip locked")),
            ).toBe(true);
          }
          queries.length = 0;
          await job.complete(claim, outcome);
          expect(queries.some((q) => /for no key update\s+skip locked/i.test(q))).toBe(true);
          expect(await claimState()).toEqual(leased);
          expect(
            (await job.claim(actor.db, { now: lapse, limit: 100 })).some(
              ({ row }) => row.id === f.taskId,
            ),
          ).toBe(false);
          expect(await claimState()).toEqual(leased);
        } finally {
          await holder.query("ROLLBACK");
        }
        expect(
          (await job.claim(actor.db, { now: at, limit: 100 })).some(
            ({ row }) => row.id === f.taskId,
          ),
        ).toBe(false);
        // Generic expiry recovery records its retry episode instead of running an expired lease.
        expect(
          (await job.claim(actor.db, { now: lapse, limit: 100 })).some(
            ({ row }) => row.id === f.taskId,
          ),
        ).toBe(false);
        const [recovery] = await seeder.db
          .select({
            due: kind === "review" ? tasks.reviewNotifyDueAt : tasks.conditionCheckDueAt,
            retry:
              kind === "review"
                ? tasks.reviewNotifyRetryLastError
                : tasks.conditionCheckRetryLastError,
          })
          .from(tasks)
          .where(eq(tasks.id, f.taskId));
        expect(recovery?.retry).toBe("lease_expired");
        if (!recovery?.due) throw new Error("lease lapse did not arm a retry");
        const reclaimed = (await job.claim(actor.db, { now: recovery.due, limit: 100 })).find(
          ({ row }) => row.id === f.taskId,
        );
        if (!reclaimed) throw new Error("task claim was not eligible after lapse");
        expect((await claimState())?.token).not.toBe(leased?.token);
        const settled = await job.run(reclaimed);
        expect(settled).toEqual({ next: null });
        await job.complete(reclaimed, settled);
        expect(await claimState()).toEqual({ token: null, until: null });
      }

      try {
        if (kind === "review") await run(createReviewReadyNotificationJob(actor.db));
        else await run(createTaskNotificationConditionsJob(actor.db));
      } finally {
        await actor.end();
        await holder.end();
      }
    }

    it("skips a busy mutation and leaves its claim for lease-lapse retry", () => exercise(false));
    it("does not try the owner lock for an unchanged task", () => exercise(true));
  });

  describe.each([false, true])("first raise rollback=%s", (rollback) => {
    it("serializes owner raises and commits one pending episode with the committed writer's text", async () => {
      const f = await fixture();
      const first = await env.session(`raise-first-${String(rollback)}`);
      const second = await env.session(`raise-second-${String(rollback)}`);
      const raised = barrier();
      const finish = barrier();
      const firstRun = first.db.transaction(async (tx) => {
        await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, f.taskId)).for("update");
        await raiseNotification(tx, { ...notificationInput(f), title: "First" });
        raised.release();
        await finish.wait;
        if (rollback) throw new Error("aborted first raise");
      });
      const firstOutcome = firstRun.then(
        () => "committed",
        () => "rolled back",
      );
      await raised.wait;
      const secondRun = second.db.transaction(async (tx) => {
        await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, f.taskId)).for("update");
        await raiseNotification(tx, { ...notificationInput(f), title: "Second" });
      });
      try {
        await env.waitUntilBlocked(second);
        expect(
          await env.readCommitted("SELECT id FROM user_notifications WHERE task_id = $1", [
            f.taskId,
          ]),
        ).toEqual([]);
      } finally {
        finish.release();
      }
      expect(await firstOutcome).toBe(rollback ? "rolled back" : "committed");
      await secondRun;
      const rows = await env.readCommitted<{ title: string; state: string; delay: string }>(
        "SELECT title, state, EXTRACT(EPOCH FROM (push_due_at - created_at))::text AS delay FROM user_notifications WHERE task_id = $1",
        [f.taskId],
      );
      expect(rows).toEqual([{ title: "Second", state: "pending", delay: "300.000000" }]);
      expect(
        await env.readCommitted(
          "SELECT id FROM task_effects WHERE task_id = $1 AND effect_kind = 'web_push'",
          [f.taskId],
        ),
      ).toEqual([]);
    });
  });

  it("concurrent sender workers claim disjoint rows and skip an independently locked notification", async () => {
    const f = await fixture();
    const ids: string[] = [];
    for (let number = 1; number <= 11; number++) {
      const taskId =
        number === 1 ? f.taskId : await insertTaskWithBaselineState(seeder, f, { number });
      const n = await raiseTestNotification(seeder.db, { ...f, taskId });
      await makeNotificationDue(seeder.db, n.id);
      ids.push(n.id);
    }
    const holder = await env.session("held notification");
    const one = await env.session("sender one");
    const two = await env.session("sender two");
    const locked = barrier();
    const release = barrier();
    const held = ids[0];
    if (!held) throw new Error("held notification missing");
    const holding = holder.db.transaction(async (tx) => {
      await tx
        .select({ id: userNotifications.id })
        .from(userNotifications)
        .where(eq(userNotifications.id, held))
        .for("update");
      locked.release();
      await release.wait;
    });
    await locked.wait;
    try {
      const claims = (
        await Promise.all([claimDueNotificationPushes(one.db), claimDueNotificationPushes(two.db)])
      ).flat();
      const claimedIds = claims.map((claim) => claim.id);
      expect(claimedIds).toHaveLength(10);
      expect(new Set(claimedIds).size).toBe(10);
      expect(new Set(claimedIds)).toEqual(new Set(ids.slice(1)));
      expect(new Set(claims.map((claim) => claim.token)).size).toBe(10);
      await env.assertNotBlocked(one);
      await env.assertNotBlocked(two);
    } finally {
      release.release();
      await holding;
    }
    expect((await claimDueNotificationPushes(one.db)).map((claim) => claim.id)).toEqual([held]);
  });

  it("a claim racing an uncommitted ack skips the row, then sends nothing after ack commit", async () => {
    const f = await fixture();
    const n = await raiseTestNotification(seeder.db, f);
    await makeNotificationDue(seeder.db, n.id);
    await addNotificationSubscription(seeder.db, f.userId, `device:${f.userId}`);
    const acker = await env.session("acker");
    const sender = await env.session("ack-racing sender");
    const acked = barrier();
    const commit = barrier();
    const acking = acker.db.transaction(async (tx) => {
      await ackTaskNotifications(tx, f.userId, f.taskId);
      acked.release();
      await commit.wait;
    });
    await acked.wait;
    try {
      expect(await claimDueNotificationPushes(sender.db)).toEqual([]);
      await env.assertNotBlocked(sender);
    } finally {
      commit.release();
      await acking;
    }
    const send = vi.fn<NotificationPushTransport>(() => Promise.resolve());
    await sendDueTestPushes(sender.db, { getTransport: () => send });
    expect(send).not.toHaveBeenCalled();
    expect(
      await env.readCommitted(
        "SELECT state, pushed_at, push_claim_token FROM user_notifications WHERE id = $1",
        [n.id],
      ),
    ).toEqual([{ state: "acked", pushed_at: null, push_claim_token: null }]);
  });
  it.each(["current goal", "stale goal", "merge-blocked"] as const)(
    "repairs a %s notification subject with the appropriate owner fence",
    async (kind) => {
      const f = await fixture();
      await updateTaskPolicy(seeder.db, f.taskId, { kind: "goal" });
      const subjectRef =
        kind === "merge-blocked"
          ? "merge-blocked:missing"
          : `goal-progress:${kind === "current goal" ? f.taskId : "missing"}`;
      const card = await raiseTestNotification(seeder.db, f, { subjectRef });
      const queries: string[] = [];
      const receiptReads = () => queries.filter((q) => /\bfrom "provider_event_receipts"/i.test(q));
      const repairer = await env.session("subject repair", { onQuery: (q) => queries.push(q) });
      const holder = await env.session("subject owner");
      await holder.query("BEGIN");
      try {
        await holder.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [f.taskId]);
        if (kind === "current goal") await repairer.query("SET lock_timeout = '1s'");
        const repairing = repairTaskNotificationCandidate(repairer.db, {
          taskId: f.taskId,
          cursor: card.id,
          notificationId: card.id,
        });
        void Promise.allSettled([repairing]);
        try {
          if (kind === "current goal") {
            expect(await repairing).toBeNull();
            expect(queries.some((q) => /for no key update/i.test(q))).toBe(false);
          } else {
            expect(await env.waitUntilBlocked(repairer, { operation: repairing })).toContain(
              holder.pid,
            );
            if (kind === "merge-blocked") expect(receiptReads()).toEqual([]);
          }
        } finally {
          await holder.query("ROLLBACK");
          await Promise.allSettled([repairing]);
        }
        expect(await repairing).toBeNull();
        if (kind === "merge-blocked") expect(receiptReads().length).toBeGreaterThan(0);
        expect(
          await env.readCommitted("SELECT state FROM user_notifications WHERE id=$1", [card.id]),
        ).toEqual([{ state: kind === "current goal" ? "pending" : "resolved" }]);
      } finally {
        await holder.query("ROLLBACK");
        await holder.end();
        await repairer.end();
      }
    },
  );

  it("a condition repair waiting on the task lock reads the committed degraded writer and keeps its marker", async () => {
    const f = await scaffoldTask(seeder.db, { taskStatus: "running", withWorker: false });
    await seeder.db.update(tasks).set({ redNotifiedAt: dbNow() }).where(eq(tasks.id, f.taskId));
    const writer = await env.session("degraded writer");
    const repairer = await env.session("condition repair");
    const claimed = barrier();
    const commit = barrier();
    const writing = writer.db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, f.taskId))
        .for(TASK_ROW_LOCK);
      await tx
        .update(agents)
        .set({ state: "errored", retryNotBefore: null })
        .where(eq(agents.id, f.coordinator.id));
      await tx.update(tasks).set({ redNotifiedAt: dbNow() }).where(eq(tasks.id, f.taskId));
      claimed.release();
      await commit.wait;
    });
    void Promise.allSettled([writing]);
    await claimed.wait;
    const repairing = repairTaskNotificationCandidate(repairer.db, {
      taskId: f.taskId,
      cursor: `0:${f.taskId}`,
      notificationId: null,
    });
    void Promise.allSettled([repairing]);
    try {
      await env.waitUntilBlocked(repairer, { operation: repairing });
    } finally {
      commit.release();
    }
    await writing;
    await repairing;
    const [markers] = await env.readCommitted<{ red: boolean }>(
      "SELECT red_notified_at IS NOT NULL AS red FROM tasks WHERE id = $1",
      [f.taskId],
    );
    expect(markers).toEqual({ red: true });
  });
  it("a condition repair waiting on the task lock keeps a review alert its writer raised with markers unchanged", async () => {
    const f = await scaffoldTask(seeder.db, { taskStatus: "running", withWorker: false });
    const stale = await raiseTestNotification(seeder.db, f, {
      category: "taskErrored",
      subjectRef: `red:${f.taskId}`,
    });
    const writer = await env.session("review writer");
    const repairer = await env.session("condition repair");
    const raised = barrier();
    const commit = barrier();
    const writing = writer.db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, f.taskId))
        .for(TASK_ROW_LOCK);
      await tx
        .update(taskStates)
        .set({ phase: "assess", assessMode: "deliverable" })
        .where(eq(taskStates.taskId, f.taskId));
      await raiseNotification(tx, {
        userId: f.userId,
        taskId: f.taskId,
        category: "taskReview",
        subjectRef: `review:${f.taskId}`,
        title: "Task ready for review",
        body: "t",
        url: "/t",
      });
      raised.release();
      await commit.wait;
    });
    void Promise.allSettled([writing]);
    await raised.wait;
    const repairing = repairTaskNotificationCandidate(repairer.db, {
      taskId: f.taskId,
      cursor: `0:${f.taskId}`,
      notificationId: null,
    });
    void Promise.allSettled([repairing]);
    try {
      await env.waitUntilBlocked(repairer, { operation: repairing });
    } finally {
      commit.release();
    }
    await writing;
    await repairing;
    expect(
      await env.readCommitted("SELECT state FROM user_notifications WHERE subject_ref = $1", [
        `review:${f.taskId}`,
      ]),
    ).toEqual([{ state: "pending" }]);
    expect(
      await env.readCommitted("SELECT state FROM user_notifications WHERE id = $1", [stale.id]),
    ).toEqual([{ state: "resolved" }]);
  });
  describe("failed child owner pushes", () => {
    /** A goal whose coordinator cannot take input, and its closed child's armed notice. */
    async function failedChildWithoutGoalie(options: { userManaged: boolean }) {
      const goal = await scaffoldTask(seeder.db, {
        withWorker: false,
        taskNumber: 1,
        coordinatorState: "working",
      });
      await updateTaskPolicy(seeder.db, goal.taskId, { kind: "goal" });
      const child = await scaffoldTask(seeder.db, {
        accountId: goal.accountId,
        userId: goal.userId,
        withWorker: false,
        taskNumber: 2,
        coordinatorState: "working",
      });
      await updateTaskPolicy(seeder.db, child.taskId, {
        projectId: goal.projectId,
        goalTaskId: goal.taskId,
        relatedTaskId: goal.taskId,
        userManaged: options.userManaged,
      });
      await seeder.db
        .update(agents)
        .set({ wireName: `retired-coordinator-${String(goal.coordinator.id)}` })
        .where(eq(agents.id, goal.coordinator.id));
      await claimTaskCloseTransition(seeder.db, child.taskId, {
        status: "failed",
        cause: "agent_exit",
        commandId: ulid(),
        ingress: "scheduler",
      });
      const notice = (await childStatusEffects(seeder.db, child.taskId)).find(
        (row) => row.status === "closed",
      );
      if (!notice) throw new Error("closed notice was not armed");
      return { goal, child, notice };
    }

    const goalPushes = (goalTaskId: string) =>
      seeder.db
        .select()
        .from(userNotifications)
        .where(
          and(
            eq(userNotifications.taskId, goalTaskId),
            eq(userNotifications.category, "goalInput"),
          ),
        );

    it("publishes the parent's push to open clients and sends it when it falls due", async () => {
      setTestDb(seeder.db);
      try {
        const { goal, child, notice } = await failedChildWithoutGoalie({ userManaged: false });
        const subscriber = subscribeTestNotifications(goal);
        try {
          expect(await EFFECT_HANDLERS.db_repair(notice.effect, { db: seeder.db })).toMatchObject({
            outcome: "succeeded",
          });
          await flushBackgroundWork();
          const [push] = await goalPushes(goal.taskId);
          expect(push).toMatchObject({
            state: "pending",
            userId: goal.userId,
            subjectRef: `child-status:${child.taskId}:failed`,
          });
          for (const frames of subscriber.clients)
            expect(
              frames.some(
                (frame) =>
                  frame.accountId === goal.accountId &&
                  frame.cards.some((card) => card.id === push?.id),
              ),
            ).toBe(true);
        } finally {
          subscriber.close();
        }
        const [push] = await goalPushes(goal.taskId);
        if (!push) throw new Error("failed child push missing");
        await makeNotificationDue(seeder.db, push.id);
        await addNotificationSubscription(seeder.db, goal.userId, `device:${goal.taskId}`);
        const send = vi.fn<NotificationPushTransport>(() => Promise.resolve());
        await sendDueTestPushes(seeder.db, { getTransport: () => send });
        expect(send).toHaveBeenCalledTimes(1);
        expect(
          await env.readCommitted(
            "SELECT state, pushed_at IS NOT NULL AS pushed FROM user_notifications WHERE id = $1",
            [push.id],
          ),
        ).toEqual([{ state: "pending", pushed: true }]);
      } finally {
        await flushBackgroundWork();
        setTestDb(null);
      }
    });

    it("refuses a claimed push once its child is reparented away from the notification's task", async () => {
      setTestDb(seeder.db);
      try {
        const { goal, child, notice } = await failedChildWithoutGoalie({ userManaged: false });
        await EFFECT_HANDLERS.db_repair(notice.effect, { db: seeder.db });
        const [push] = await goalPushes(goal.taskId);
        if (!push) throw new Error("failed child push missing");
        await makeNotificationDue(seeder.db, push.id);
        await addNotificationSubscription(seeder.db, goal.userId, `device:${goal.taskId}`);
        const sender = await env.session("reparented child sender");
        const [claim] = await claimDueNotificationPushes(sender.db);
        if (claim?.id !== push.id) throw new Error("push was not claimed");

        // A writer moves the child under another goal between the claim and the send.
        const other = await scaffoldTask(seeder.db, {
          accountId: goal.accountId,
          userId: goal.userId,
          withWorker: false,
          taskNumber: 3,
        });
        await updateTaskPolicy(seeder.db, other.taskId, {
          kind: "goal",
          projectId: goal.projectId,
        });
        const writer = await env.session("reparenting writer");
        await updateTaskPolicy(writer.db, child.taskId, {
          goalTaskId: other.taskId,
          relatedTaskId: other.taskId,
        });

        const send = vi.fn<NotificationPushTransport>(() => Promise.resolve());
        await sendClaimedNotificationPush(sender.db, claim, { getTransport: () => send });
        expect(send).not.toHaveBeenCalled();
        expect(
          await env.readCommitted(
            "SELECT state, pushed_at, push_claim_token FROM user_notifications WHERE id = $1",
            [push.id],
          ),
        ).toEqual([{ state: "resolved", pushed_at: null, push_claim_token: null }]);
      } finally {
        await flushBackgroundWork();
        setTestDb(null);
      }
    });

    it("never pushes the parent owner for a user-managed failed child", async () => {
      setTestDb(seeder.db);
      try {
        const { goal, notice } = await failedChildWithoutGoalie({ userManaged: true });
        expect(await EFFECT_HANDLERS.db_repair(notice.effect, { db: seeder.db })).toEqual({
          outcome: "retryable",
          error: "parent coordinator is not ready",
        });
        await seeder.db
          .update(agents)
          .set({ stopReason: RETIRED_STOP_REASON, intentionalStopAt: new Date() })
          .where(eq(agents.id, goal.coordinator.id));
        expect(await EFFECT_HANDLERS.db_repair(notice.effect, { db: seeder.db })).toMatchObject({
          outcome: "succeeded",
        });
        expect(
          (
            await seeder.db.select().from(taskEffects).where(eq(taskEffects.id, notice.effect.id))
          )[0]?.result,
        ).toEqual({
          childStatusNoticeDropped: { refId: notice.refId, reason: "recipient_unavailable" },
        });
        expect(await goalPushes(goal.taskId)).toEqual([]);
        expect(
          await seeder.db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.refId, notice.refId)),
        ).toEqual([]);
      } finally {
        await flushBackgroundWork();
        setTestDb(null);
      }
    });
  });
});
