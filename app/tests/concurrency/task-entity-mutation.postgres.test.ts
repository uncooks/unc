import { deadlockCount, nowaitProbe } from "../helpers/postgres-lock-probes";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { tasks } from "@/server/db/schema";
import { registerTaskCardUpsert } from "@/server/task-state/card-cursor";
import {
  createTaskEntityMutationBoundary,
  type TaskEntityMutationFrame,
} from "@/server/task-state/entity-mutation";
import { InMemoryTaskEntityStore } from "@/server/task-state/entity-store";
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

describePostgres("task entity mutation boundary locks", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let fixture: ProjectFixture;
  let taskNumber = 1;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "task_entity_boundary", schema: { kind: "app" } });
    seed = await env.session("task entity boundary seeder");
    fixture = await seedProjectFixture(seed);
  }, 120_000);

  afterAll(async () => {
    await seed.end();
    await env.destroy();
  });

  async function task(label: string): Promise<string> {
    const number = taskNumber++;
    const taskId = `${label}-${crypto.randomUUID()}`;
    await insertTaskWithBaselineState(seed, fixture, {
      taskId,
      number,
      slug: `${label}-${String(number)}`,
    });
    await seed.db.transaction(
      async (tx) =>
        await Promise.resolve(
          registerTaskCardUpsert(
            tx,
            { taskId, projectId: fixture.projectId },
            { touchUpdatedAt: false, boundaryFrame: true },
          ),
        ),
    );
    return taskId;
  }

  async function warm(
    boundary: ReturnType<typeof createTaskEntityMutationBoundary>,
    taskId: string,
  ): Promise<void> {
    const resident = await boundary.settleFill(
      seed.db.transaction((tx) => boundary.fillInTransaction(tx, taskId)),
      taskId,
    );
    if (resident === null) throw new Error(`failed to warm ${taskId}`);
  }

  async function waitUntilLockWait(session: PostgresSession): Promise<void> {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const rows = await seed.query<{ wait_event_type: string | null }>(
        "SELECT wait_event_type FROM pg_stat_activity WHERE application_name = $1 AND datname = current_database()",
        [session.applicationName],
      );
      if (rows[0]?.wait_event_type === "Lock") return;
      if (Date.now() >= deadline) {
        throw new Error(`${session.name} did not enter a PostgreSQL lock wait`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it("serves a warmed resident while another backend holds the task row lock", async () => {
    const taskId = await task("warm-read");
    const holder = await env.session("warm read lock holder");
    const store = new InMemoryTaskEntityStore();
    const boundary = createTaskEntityMutationBoundary({
      db: seed.db,
      store,
      publish: () => undefined,
    });
    await warm(boundary, taskId);

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [taskId]);
    try {
      const read = Promise.resolve(boundary.get(taskId));
      expect(await settleState(read)).toBe("fulfilled");
      expect(await read).toEqual(store.get(taskId));
    } finally {
      await holder.query("ROLLBACK");
      await holder.end();
    }
  }, 120_000);

  it("serializes two mutations of one task before either derives its post-image", async () => {
    const taskId = await task("one-task");
    const [first, second] = await Promise.all([
      env.session("first same-task mutation"),
      env.session("second same-task mutation"),
    ]);
    const store = new InMemoryTaskEntityStore();
    const frames: TaskEntityMutationFrame[] = [];
    const boundary = createTaskEntityMutationBoundary({
      db: seed.db,
      store,
      publish: (frame) => {
        frames.push(frame);
      },
    });
    await warm(boundary, taskId);
    let firstLocked!: () => void;
    let releaseFirst!: () => void;
    const locked = new Promise<void>((resolve) => {
      firstLocked = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const firstTransaction = first.db.transaction(async (tx) => {
      const commit = await boundary.mutateInTransaction(tx, taskId, async (ownerTx) => {
        await ownerTx.update(tasks).set({ title: "first" }).where(eq(tasks.id, taskId));
        return { value: "first", sources: ["tasks.title"] };
      });
      firstLocked();
      await release;
      return commit;
    });
    const firstSettled = boundary.settle(firstTransaction, [taskId]);
    await locked;

    const secondTransaction = second.db.transaction((tx) =>
      boundary.mutateInTransaction(tx, taskId, async (ownerTx) => {
        await ownerTx.update(tasks).set({ title: "second" }).where(eq(tasks.id, taskId));
        return { value: "second", sources: ["tasks.title"] };
      }),
    );
    const secondSettled = boundary.settle(secondTransaction, [taskId]);

    try {
      await waitUntilLockWait(second);
      expect(await settleState(secondSettled)).toBe("pending");
      releaseFirst();
      await expect(Promise.all([firstSettled, secondSettled])).resolves.toEqual([
        "first",
        "second",
      ]);

      expect(frames).toHaveLength(2);
      expect(frames[1]?.fromVersion).toBe(frames[0]?.toVersion);
      expect(store.get(taskId)?.entity.title).toBe("second");
    } finally {
      releaseFirst();
      await Promise.allSettled([firstSettled, secondSettled]);
      await Promise.all([first.end(), second.end()]);
    }
  }, 120_000);

  it.each([false, true])(
    "capture and mutation lock goals first (capture first: %s)",
    async (captureFirst) => {
      const goalId = await task("z-goal");
      const childId = await task("a-child");
      await seed.db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, goalId));
      await seed.db
        .update(tasks)
        .set({ goalTaskId: goalId, parentTaskId: goalId })
        .where(eq(tasks.id, childId));
      const first = await env.session("goal batch first");
      const second = await env.session("goal batch second");
      const gate = await env.session("goal batch gate");
      const frames: TaskEntityMutationFrame[] = [];
      const boundary = createTaskEntityMutationBoundary({
        store: new InMemoryTaskEntityStore(),
        publish: (frame) => {
          frames.push(frame);
        },
      });
      const run = (session: PostgresSession, capture: boolean) =>
        boundary.settle(
          session.db.transaction((tx) =>
            capture
              ? boundary.captureCommittedBatchInTransaction(tx, [
                  { taskId: childId, sources: ["tasks.title"] },
                  { taskId: goalId, sources: ["tasks.title"] },
                ])
              : boundary.mutateBatchInTransaction(tx, [childId, goalId], async (ownerTx) => {
                  await ownerTx
                    .update(tasks)
                    .set({ title: "updated" })
                    .where(eq(tasks.id, childId));
                  return { value: null, targets: [{ taskId: childId, sources: ["tasks.title"] }] };
                }),
          ),
          [childId, goalId],
        );
      const before = await deadlockCount(env, [first, second]);
      await gate.query("BEGIN");
      await gate.query("SELECT id FROM tasks WHERE id=$1 FOR SHARE", [childId]);
      const firstRun = run(first, captureFirst);
      const firstSettled = Promise.allSettled([firstRun]);
      let secondSettled: Promise<(PromiseRejectedResult | { status: "fulfilled" })[]> | undefined;
      try {
        expect(await env.waitUntilBlocked(first, { operation: firstRun })).toContain(gate.pid);
        expect(
          await nowaitProbe(seed, "SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE NOWAIT", [
            goalId,
          ]),
        ).toBe("locked");
        expect(frames).toEqual([]);
        const secondRun = run(second, !captureFirst);
        secondSettled = Promise.allSettled([secondRun]);
        expect(await env.waitUntilBlocked(second, { operation: secondRun })).toContain(first.pid);
      } finally {
        await gate.query("ROLLBACK");
        expect((await firstSettled).every((result) => result.status === "fulfilled")).toBe(true);
        if (secondSettled)
          expect((await secondSettled).every((result) => result.status === "fulfilled")).toBe(true);
        await gate.end();
      }
      expect(await deadlockCount(env, [first, second])).toBe(before);
      expect(frames.length).toBeGreaterThan(0);
      await first.end();
      await second.end();
    },
  );

  it("sorts two-task lock sets so opposite caller order cannot deadlock", async () => {
    const [leftTaskId, rightTaskId] = await Promise.all([task("left"), task("right")]);
    expect(leftTaskId.localeCompare(rightTaskId)).toBeLessThan(0);
    const [first, second, holder] = await Promise.all([
      env.session("first opposite-order mutation"),
      env.session("second opposite-order mutation"),
      env.session("opposite-order right-row holder"),
    ]);
    const store = new InMemoryTaskEntityStore();
    const boundary = createTaskEntityMutationBoundary({
      db: seed.db,
      store,
      publish: () => undefined,
    });
    await warm(boundary, leftTaskId);
    await warm(boundary, rightTaskId);
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [rightTaskId]);

    const run = (session: PostgresSession, taskIds: string[], title: string) => {
      const transaction = session.db.transaction((tx) =>
        boundary.mutateBatchInTransaction(tx, taskIds, async (ownerTx) => {
          for (const taskId of taskIds) {
            await ownerTx.update(tasks).set({ title }).where(eq(tasks.id, taskId));
          }
          return {
            value: title,
            targets: taskIds.map((taskId) => ({ taskId, sources: ["tasks.title"] as const })),
          };
        }),
      );
      return boundary.settle(transaction, taskIds);
    };

    // The reversed caller starts first while the larger id is held elsewhere.
    // A sorted boundary acquires the smaller id before waiting for the larger.
    // Without sorting it waits for the larger with no lock, then deadlocks with
    // the forward caller after the holder releases it.
    const secondSettled = run(second, [rightTaskId, leftTaskId], "reverse caller");
    await waitUntilLockWait(second);
    const firstSettled = run(first, [leftTaskId, rightTaskId], "forward caller");

    try {
      await waitUntilLockWait(first);
      await holder.query("ROLLBACK");
      await expect(Promise.all([firstSettled, secondSettled])).resolves.toEqual([
        "forward caller",
        "reverse caller",
      ]);
      expect(store.get(leftTaskId)?.entity.title).toBe("forward caller");
      expect(store.get(rightTaskId)?.entity.title).toBe("forward caller");
    } finally {
      await holder.query("ROLLBACK");
      await Promise.allSettled([firstSettled, secondSettled]);
      await Promise.all([first.end(), second.end(), holder.end()]);
    }
  }, 120_000);
});
