import { afterEach, beforeEach, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { tasks } from "@/server/db/schema";
import { dbNowPlus } from "@/server/db/sql-clock";
import {
  lockProjectArtifactDeletion,
  runProjectDeletionTransaction,
} from "@/server/artifacts/project-serial";
import { LockContentionBusyError } from "@/server/db/lock-contention-busy";
import { claimDueRows, completeDueRow, type DueRowColumns } from "@/server/scheduler/due-work";
import {
  conversationRetentionColumns,
  taskDataRetentionColumns,
} from "@/server/scheduler/due-work-jobs";
import { reviewNotifyColumns, taskConditionColumns } from "@/server/scheduler/due-work-columns";
import {
  armTaskDataRetention,
  armTaskDueWork,
  armTaskQuiescence,
  flushTaskDueWork,
} from "@/server/scheduler/due-work-producers";
import { quiescenceColumns } from "@/server/scheduler/due-work-columns";
import { lockTaskCardMutation, recordTaskCardUpsert } from "@/server/task-state/card-publication";
import { applyTaskOwnerMutations } from "@/server/task-state/owner-mutations";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  gateBeforeCommit,
  pgErrorInfo,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { nowaitProbe } from "../helpers/postgres-lock-probes";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

function required<T>(items: T[]): T {
  const item = items[0];
  if (!item) throw new Error("expected one row");
  return item;
}

/** Pause a root handle's own transaction right after its first statement. */
function pauseAfterFirstStatement(session: PostgresSession) {
  const entered = barrier();
  const released = barrier();
  const db = new Proxy(session.db, {
    get(source, property, receiver): AppDb[keyof AppDb] {
      if (property !== "transaction")
        return Reflect.get(source, property, receiver) as AppDb[keyof AppDb];
      return <T>(body: (tx: never) => Promise<T>): Promise<T> =>
        session.db.transaction((tx) => {
          let statements = 0;
          const paused = new Proxy(tx, {
            get(target, key, txReceiver): Tx[keyof Tx] {
              if (key !== "execute") return Reflect.get(target, key, txReceiver) as Tx[keyof Tx];
              return (async (...args: Parameters<Tx["execute"]>) => {
                const result = await target.execute(...args);
                statements += 1;
                if (statements === 1) {
                  entered.release();
                  await released.wait;
                }
                return result;
              }) as Tx[keyof Tx];
            },
          });
          return body(paused as never);
        });
    },
  }) as AppDb;
  return {
    db,
    entered: entered.wait,
    release: () => {
      released.release();
    },
  };
}

describePostgres("due-work producers overlapping a claim", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let producer: PostgresSession;
  let scaffold: ScaffoldResult;
  let now: Date;
  const later = (ms: number) => new Date(now.getTime() + ms);

  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "due-producer-claim", schema: { kind: "app" } });
    seed = await env.session("seed");
    first = await env.session("claim-one");
    second = await env.session("claim-two");
    producer = await env.session("producer");
    for (const session of [first, second, producer])
      await session.query("SET statement_timeout = '10s'");
    scaffold = await scaffoldTask(seed.db, { withWorker: false });
    now = required(
      await seed.query<{ now: Date }>(
        "SELECT date_trunc('milliseconds', clock_timestamp()) + interval '1 minute' AS now",
      ),
    ).now;
  }, 180_000);

  afterEach(async () => {
    await env.destroy();
  });

  const readTask = async () =>
    required(
      await env.readCommitted<{
        review_notify_due_at: Date | null;
        review_notify_claim_token: string | null;
        task_data_retention_due_at: Date | null;
        task_data_retention_claim_token: string | null;
      }>(
        `SELECT review_notify_due_at, review_notify_claim_token,
                task_data_retention_due_at, task_data_retention_claim_token
           FROM tasks WHERE id = $1`,
        [scaffold.taskId],
      ),
    );

  /**
   * Park a claim before commit and probe the claimed task row. Task jobs lock
   * it FOR NO KEY UPDATE, so a foreign-key KEY SHARE gets through. Archived
   * task-data retention deletes the task and keeps FOR UPDATE.
   */
  async function probeClaimedTaskRow(
    columns: DueRowColumns,
    expected: "acquired" | "locked",
  ): Promise<void> {
    await seed.query(`UPDATE tasks SET ${columns.dueColumn.name} = $1 WHERE id = $2`, [
      now,
      scaffold.taskId,
    ]);
    const gate = gateBeforeCommit(first);
    const claiming = claimDueRows(gate.db, { ...columns, limit: 1, now });
    try {
      await gate.entered;
      expect(
        await nowaitProbe(second, "SELECT 1 FROM tasks WHERE id = $1 FOR KEY SHARE NOWAIT", [
          scaffold.taskId,
        ]),
      ).toBe(expected);
    } finally {
      gate.release();
      await Promise.allSettled([claiming]);
    }
    expect(required(await claiming).id).toBe(scaffold.taskId);
  }

  it("review-notify claims admit KEY SHARE on the task row", async () => {
    await probeClaimedTaskRow(reviewNotifyColumns, "acquired");
  });

  it("keeps coalesced quiescence demand across a running claim and fences stale completion", async () => {
    await armTaskQuiescence(seed.db, scaffold.taskId, { now });
    await armTaskQuiescence(seed.db, scaffold.taskId, { now: later(10) });
    const claimed = required(await claimDueRows(first.db, { ...quiescenceColumns, limit: 1, now }));
    const token = claimed.quiescenceClaimToken;
    if (!token) throw new Error("claim token missing");
    expect(await claimDueRows(second.db, { ...quiescenceColumns, limit: 1, now })).toEqual([]);
    await armTaskQuiescence(producer.db, scaffold.taskId, { now: later(500) });
    await completeDueRow(first.db, {
      ...quiescenceColumns,
      id: scaffold.taskId,
      token,
      nextDueAt: null,
    });
    const replacement = required(
      await claimDueRows(second.db, {
        ...quiescenceColumns,
        limit: 1,
        now: later(500),
      }),
    );
    expect(replacement.quiescenceClaimToken).not.toBe(token);
    await completeDueRow(first.db, {
      ...quiescenceColumns,
      id: scaffold.taskId,
      token,
      nextDueAt: null,
    });
    const [current] = await seed.db.select().from(tasks).where(eq(tasks.id, scaffold.taskId));
    expect(current?.quiescenceClaimToken).toBe(replacement.quiescenceClaimToken);
  });

  it("condition-check claims admit KEY SHARE on the task row", async () => {
    await probeClaimedTaskRow(taskConditionColumns, "acquired");
  });

  it("conversation retention claims admit KEY SHARE on the task row", async () => {
    await probeClaimedTaskRow(conversationRetentionColumns, "acquired");
  });

  it("task-data retention claims keep the task row FOR UPDATE", async () => {
    await probeClaimedTaskRow(taskDataRetentionColumns, "locked");
  });

  it("keeps review-notify demand armed behind an uncommitted claim", async () => {
    // Both task deadlines are pending, so the snapshot guard alone would skip the row.
    await seed.db
      .update(tasks)
      .set({ reviewNotifyDueAt: now, conditionCheckDueAt: now })
      .where(eq(tasks.id, scaffold.taskId));
    const gate = gateBeforeCommit(first);
    const claiming = claimDueRows(gate.db, { ...reviewNotifyColumns, limit: 1, now });
    let arming: Promise<void> | undefined;
    try {
      await gate.entered;
      arming = producer.db.transaction(async (tx) => {
        await armTaskDueWork(tx, scaffold.taskId, { now: later(500) });
        // The collector flush must wait for the claim, then use a fresh snapshot.
        await flushTaskDueWork(tx);
      });
      expect(await env.waitUntilBlocked(producer)).toContain(first.pid);
      expect(await settleState(arming)).toBe("pending");
    } finally {
      gate.release();
      await Promise.allSettled([claiming, arming]);
    }
    await arming;
    const claimed = required(await claiming);
    const token = claimed.reviewNotifyClaimToken;
    if (!token) throw new Error("claim token missing");
    expect(await readTask()).toMatchObject({
      review_notify_due_at: later(500),
      review_notify_claim_token: token,
    });
    await completeDueRow(first.db, {
      ...reviewNotifyColumns,
      id: scaffold.taskId,
      token,
      nextDueAt: null,
    });
    expect(await readTask()).toMatchObject({
      review_notify_due_at: later(500),
      review_notify_claim_token: null,
    });
    expect(
      await claimDueRows(first.db, { ...reviewNotifyColumns, limit: 1, now: later(499) }),
    ).toEqual([]);
    expect(
      required(await claimDueRows(second.db, { ...reviewNotifyColumns, limit: 1, now: later(500) }))
        .id,
    ).toBe(scaffold.taskId);
  });

  it("keeps task-data retention demand armed behind an uncommitted claim", async () => {
    await seed.db
      .update(tasks)
      .set({ taskDataRetentionDueAt: now })
      .where(eq(tasks.id, scaffold.taskId));
    const gate = gateBeforeCommit(first);
    const claiming = claimDueRows(gate.db, { ...taskDataRetentionColumns, limit: 1, now });
    let arming: Promise<void> | undefined;
    try {
      await gate.entered;
      arming = armTaskDataRetention(producer.db, scaffold.taskId, { now: later(500) });
      expect(await env.waitUntilBlocked(producer)).toContain(first.pid);
      expect(await settleState(arming)).toBe("pending");
    } finally {
      gate.release();
      await Promise.allSettled([claiming, arming]);
    }
    await arming;
    const token = required(await claiming).taskDataRetentionClaimToken;
    if (!token) throw new Error("claim token missing");
    expect(await readTask()).toMatchObject({
      task_data_retention_due_at: later(500),
      task_data_retention_claim_token: token,
    });
    await completeDueRow(first.db, {
      ...taskDataRetentionColumns,
      id: scaffold.taskId,
      token,
      nextDueAt: null,
    });
    expect(
      await claimDueRows(first.db, { ...taskDataRetentionColumns, limit: 1, now: later(499) }),
    ).toEqual([]);
    expect(
      required(
        await claimDueRows(second.db, { ...taskDataRetentionColumns, limit: 1, now: later(500) }),
      ).id,
    ).toBe(scaffold.taskId);
  });

  it("holds the row lock from a root handle until its guarded update commits", async () => {
    await seed.db
      .update(tasks)
      .set({ taskDataRetentionDueAt: now })
      .where(eq(tasks.id, scaffold.taskId));
    const paused = pauseAfterFirstStatement(producer);
    const arming = armTaskDataRetention(paused.db, scaffold.taskId, { now: later(500) });
    try {
      await paused.entered;
      expect(await claimDueRows(second.db, { ...taskDataRetentionColumns, limit: 1, now })).toEqual(
        [],
      );
      await env.assertNotBlocked(second);
      expect(await readTask()).toMatchObject({
        task_data_retention_due_at: now,
        task_data_retention_claim_token: null,
      });
    } finally {
      paused.release();
      await Promise.allSettled([arming]);
    }
    await arming;
    expect(
      required(await claimDueRows(second.db, { ...taskDataRetentionColumns, limit: 1, now })).id,
    ).toBe(scaffold.taskId);
  });

  /**
   * Run `lockProjectArtifactDeletion` under the deletion retry wrapper and
   * release `retried` once one attempt has failed on a held task row.
   */
  function lockForDeletion(session: PostgresSession, projectId: string) {
    const retried = barrier();
    let attempts = 0;
    const deleting = runProjectDeletionTransaction(() =>
      session.db.transaction(async (tx) => {
        attempts += 1;
        if (attempts === 2) retried.release();
        await lockProjectArtifactDeletion(tx, [projectId]);
        const [row] = await tx
          .select({ cardChangeSeq: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.projectId, projectId));
        return row?.cardChangeSeq ?? null;
      }),
    );
    return { deleting, retried: retried.wait };
  }

  it("lets a task row written twice commit while project deletion retries", async () => {
    // Later than the database clock, so the producer's least(...) rewrites them.
    const pending = dbNowPlus(sql`interval '1 hour'`);
    await seed.db
      .update(tasks)
      .set({ reviewNotifyDueAt: pending, conditionCheckDueAt: pending })
      .where(eq(tasks.id, scaffold.taskId));
    const writer = await env.session("task-writer");
    const deleter = await env.session("project-deleter");
    const armed = barrier();
    const mayPublish = barrier();
    const writing = writer.db.transaction(async (tx) => {
      const target = await lockTaskCardMutation(tx, {
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        writerKind: "task",
      });
      await armTaskDueWork(tx, scaffold.taskId);
      armed.release();
      await mayPublish.wait;
      // Second write of the same row: its FK recheck takes project KEY SHARE.
      await recordTaskCardUpsert(tx, target);
    });
    await armed.wait;
    const deletion = lockForDeletion(deleter, scaffold.projectId);
    try {
      await deletion.retried;
    } finally {
      mayPublish.release();
    }
    await writing;
    expect(await deletion.deleting).not.toBeNull();
    const due = required(
      await env.readCommitted<{ due: boolean }>(
        `SELECT review_notify_due_at < now() + interval '1 minute' AS due FROM tasks WHERE id = $1`,
        [scaffold.taskId],
      ),
    );
    expect(due.due).toBe(true);
  });

  it("lets an owner mutation followed by an enqueue commit while project deletion retries", async () => {
    const queued = await scaffoldTask(seed.db, {
      withWorker: false,
      taskStatus: "created",
      taskSlug: "queued-during-deletion",
    });

    const writer = await env.session("enqueue-writer");
    const deleter = await env.session("enqueue-project-deleter");
    const written = barrier();
    const mayEnqueue = barrier();
    const writing = writer.db.transaction(async (tx) => {
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, queued.taskId)).for("update");
      if (!task) throw new Error("queued task missing");
      await applyTaskOwnerMutations(tx, task, [
        {
          ownerKind: "task",
          ownerId: null,
          expected: { progressNote: task.progressNote },
          changes: { progressNote: "queued during deletion" },
        },
      ]);
      written.release();
      await mayEnqueue.wait;

      return { changed: true };
    });
    await written.wait;
    const deletion = lockForDeletion(deleter, queued.projectId);
    try {
      await deletion.retried;
    } finally {
      mayEnqueue.release();
    }
    expect(await writing).toMatchObject({ changed: true });
    expect(await deletion.deleting).not.toBeNull();
    const [row] = await seed.db
      .select({ progressNote: tasks.progressNote })
      .from(tasks)
      .where(eq(tasks.id, queued.taskId));
    expect(row).toEqual({ progressNote: "queued during deletion" });
  });

  it("fails the deletion task scan NOWAIT and reports a busy project after the last retry", async () => {
    const holder = await env.session("task-holder");
    const deleter = await env.session("nowait-project-deleter");
    const held = barrier();
    const release = barrier();
    const holding = holder.db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, scaffold.taskId))
        .for("update");
      held.release();
      await release.wait;
    });
    try {
      await held.wait;
      const direct = deleter.db.transaction((tx) =>
        lockProjectArtifactDeletion(tx, [scaffold.projectId]),
      );
      const error = await direct.then(
        () => {
          throw new Error("deletion lock should fail on a held task row");
        },
        (reason: Error) => reason,
      );
      expect(pgErrorInfo(error).code).toBe("55P03");
      await env.assertNotBlocked(deleter);
      let attempts = 0;
      let elapsed = 0;
      await expect(
        runProjectDeletionTransaction(
          () =>
            deleter.db.transaction(async (tx) => {
              attempts += 1;
              await lockProjectArtifactDeletion(tx, [scaffold.projectId]);
            }),
          {
            sleep: (ms) => {
              elapsed += ms;
              return Promise.resolve();
            },
            now: () => elapsed,
          },
        ),
      ).rejects.toBeInstanceOf(LockContentionBusyError);
      // Whatever the jitter, the 20 s budget fits 24 retries and ends on its deadline.
      expect(attempts).toBe(25);
      expect(elapsed).toBe(20_000);
    } finally {
      release.release();
      await holding;
    }
  });
});
