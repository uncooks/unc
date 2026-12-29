/** Real-PG witnesses for transaction-local card demand and the single root-tail statement. */
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import {
  bindCardCursor,
  registerTaskCardDelete,
  registerTaskCardUpsert,
  type CursorRef,
} from "@/server/task-state/card-cursor";
import { registerCardFloor } from "@/server/task-state/card-cursor-intents";
import type { Tx } from "@/server/task-state/tx";
import { must } from "../helpers/assert";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  instrumentPostgresPool,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  insertTaskWithBaselineState,
  seedProjectFixture,
  type ProjectFixture,
} from "../helpers/postgres-task-state";

type Trace = ReturnType<typeof instrumentPostgresPool>;

describePostgres("project card cursor under real concurrency", () => {
  let env: PostgresTestEnv, seeder: PostgresSession;
  const actors: PostgresSession[] = [];
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "cardcursor", schema: { kind: "app" } });
    seeder = await env.session("seeder");
    // The selected backend pauses inside the real final statement AFTER taking
    // the counter lock. No application SQL follows that statement before COMMIT.
    await seeder.query(`CREATE FUNCTION test_card_counter_gate() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE gate text := current_setting('unc.test_card_counter_gate', true);
      BEGIN
        IF gate IS NOT NULL AND gate <> '' THEN
          PERFORM pg_advisory_xact_lock(gate::bigint);
        END IF;
        RETURN NEW;
      END $$`);
    await seeder.query(`CREATE TRIGGER test_card_counter_gate
      BEFORE UPDATE ON project_task_card_counters
      FOR EACH ROW EXECUTE FUNCTION test_card_counter_gate()`);
  }, 180_000);
  afterEach(async () => {
    for (const actor of actors.splice(0)) await actor.end();
  });
  afterAll(async () => {
    await env.destroy();
  });

  async function actor(name: string) {
    const session = await env.session(name);
    actors.push(session);
    return session;
  }
  async function counterSeq(projectId: string) {
    const rows = await env.readCommitted<{ seq: string }>(
      "SELECT seq::text AS seq FROM project_task_card_counters WHERE project_id=$1",
      [projectId],
    );
    return Number(must(rows[0], "creation counter").seq);
  }
  async function tasksFor(fixture: ProjectFixture, count: number) {
    const ids: string[] = [];
    for (let number = 1; number <= count; number++)
      ids.push(await insertTaskWithBaselineState(seeder, fixture, { number }));
    return ids;
  }
  it("private deletion advances the floor atomically without an identifiable tombstone", async () => {
    const fixture = await seedProjectFixture(seeder);
    const [taskId] = await tasksFor(fixture, 1);
    const id = must(taskId, "private task");
    const before = await counterSeq(fixture.projectId);
    const writer = await actor("private delete");
    await expect(
      writer.db.transaction(async (tx) => {
        registerTaskCardDelete(tx, {
          projectId: fixture.projectId,
          taskId: id,
          privateDelete: true,
        });
        await tx.execute(sql`DELETE FROM tasks WHERE id = ${id}`);
        throw new Error("rollback private deletion");
      }),
    ).rejects.toThrow("rollback private deletion");
    expect(await counterSeq(fixture.projectId)).toBe(before);
    await writer.db.transaction(async (tx) => {
      registerTaskCardDelete(tx, { projectId: fixture.projectId, taskId: id, privateDelete: true });
      // An explicit pruning floor in the same root must not be lost.
      registerCardFloor(tx, fixture.projectId, before);
      await tx.execute(sql`DELETE FROM tasks WHERE id = ${id}`);
    });
    const [counter] = await env.readCommitted<{ seq: string; floor: string }>(
      "SELECT seq::text, journal_floor_seq::text AS floor FROM project_task_card_counters WHERE project_id=$1",
      [fixture.projectId],
    );
    expect(Number(counter?.seq)).toBe(before + 1);
    expect(Number(counter?.floor)).toBe(before + 1);
    expect(
      await env.readCommitted(
        "SELECT task_id FROM task_card_changes WHERE project_id=$1 AND kind='delete'",
        [fixture.projectId],
      ),
    ).toEqual([]);
    expect(await env.readCommitted("SELECT id FROM tasks WHERE id=$1", [id])).toEqual([]);
  });

  async function demand(tx: Tx, projectId: string, taskId: string) {
    await tx.execute(sql`SELECT id FROM tasks WHERE id=${taskId} FOR NO KEY UPDATE`);
    return registerTaskCardUpsert(tx, { projectId, taskId });
  }
  async function gateCounter(owner: PostgresSession) {
    const control = await actor("counter statement trigger control");
    await control.query("BEGIN");
    await control.query("SELECT pg_advisory_xact_lock(1791005)");
    await owner.query("SET unc.test_card_counter_gate='1791005'");
    let released = false;
    return {
      control,
      async release() {
        if (!released) {
          released = true;
          await control.query("COMMIT");
        }
      },
    };
  }
  function finalTail(trace: Trace, end: "commit" | "rollback" = "commit") {
    const cards = trace.queries.filter((query) => /WITH\s+card_input/.test(query.sql));
    expect(cards).toHaveLength(1);
    const card = must(cards[0], "final card statement");
    expect(card.transaction).not.toBeNull();
    expect(
      trace.queries
        .slice(trace.queries.indexOf(card) + 1)
        .filter((query) => query.transaction === card.transaction)
        .map((query) => query.kind),
    ).toEqual([end]);
  }

  it("does not take the counter during a long body; another task stamps first and the pending demand binds only at the tail", async () => {
    const fixture = await seedProjectFixture(seeder);
    const [taskA, taskB] = await tasksFor(fixture, 2);
    const a = must(taskA, "task A"),
      b = must(taskB, "task B");
    const initial = await counterSeq(fixture.projectId);
    const first = await actor("long owner body"),
      second = await actor("short owner body");
    const entered = barrier(),
      release = barrier();
    const trace = instrumentPostgresPool(first.db.$client);
    trace.start();
    let ref: CursorRef | undefined;
    let bound: number | null | undefined;
    const holding = first.db.transaction(async (tx) => {
      ref = await demand(tx, fixture.projectId, a);
      bindCardCursor(tx, ref, (value) => {
        bound = value;
      });
      expect(ref.state).toBe("pending");
      expect(() => ref?.value).toThrow("not bound before root finalization");
      entered.release();
      await release.wait;
    });
    const done = Promise.allSettled([holding]);
    try {
      await entered.wait;
      expect(trace.queries.some((query) => query.sql.includes("project_task_card_counters"))).toBe(
        false,
      );
      expect(bound).toBeUndefined();
      const next = await second.db.transaction((tx) => demand(tx, fixture.projectId, b));
      expect(next.value).toBe(initial + 1);
      expect(await counterSeq(fixture.projectId)).toBe(initial + 1);
      expect(await settleState(holding)).toBe("pending");
      expect(must(ref, "pending cursor").state).toBe("pending");
      expect(bound).toBeUndefined();
      release.release();
      await holding;
      expect(must(ref, "bound cursor").value).toBe(initial + 2);
      expect(bound).toBe(initial + 2);
      finalTail(trace);
    } finally {
      release.release();
      await done;
      trace.restore();
    }
  });

  it("serializes contending final statements and never commits a higher cursor ahead of its counter owner", async () => {
    const fixture = await seedProjectFixture(seeder);
    const [taskA, taskB] = await tasksFor(fixture, 2);
    const initial = await counterSeq(fixture.projectId);
    const first = await actor("first final statement"),
      second = await actor("second final statement");
    const gate = await gateCounter(first);
    const firstRun = first.db.transaction((tx) =>
      demand(tx, fixture.projectId, must(taskA, "task A")),
    );
    const firstDone = Promise.allSettled([firstRun]);
    let secondRun: Promise<CursorRef> | undefined;
    try {
      expect(await env.waitUntilBlocked(first, { operation: firstRun })).toContain(
        gate.control.pid,
      );
      secondRun = second.db.transaction((tx) =>
        demand(tx, fixture.projectId, must(taskB, "task B")),
      );
      const secondDone = Promise.allSettled([secondRun]);
      try {
        expect(await env.waitUntilBlocked(second, { operation: secondRun })).toContain(first.pid);
        expect(await settleState(secondRun)).toBe("pending");
        expect(await counterSeq(fixture.projectId)).toBe(initial);
        await gate.release();
        expect((await firstRun).value).toBe(initial + 1);
        expect((await secondRun).value).toBe(initial + 2);
        expect(await counterSeq(fixture.projectId)).toBe(initial + 2);
      } finally {
        await gate.release();
        await secondDone;
      }
    } finally {
      await gate.release();
      await firstDone;
    }
  });

  it.each(["body", "binding"] as const)(
    "consumes no counter or stamp when the %s phase aborts",
    async (phase) => {
      const fixture = await seedProjectFixture(seeder);
      const [taskA, taskB] = await tasksFor(fixture, 2);
      const initial = await counterSeq(fixture.projectId);
      const worker = await actor("rollback root");
      const trace = instrumentPostgresPool(worker.db.$client);
      trace.start();
      let discarded: CursorRef | undefined;
      try {
        await expect(
          worker.db.transaction(async (tx) => {
            discarded = await demand(tx, fixture.projectId, must(taskA, "task A"));
            if (phase === "body") throw new Error("abort body");
            bindCardCursor(tx, discarded, (value) => {
              expect(value).toBe(initial + 1);
              throw new Error("abort binding");
            });
          }),
        ).rejects.toThrow(`abort ${phase}`);
        expect(must(discarded, "discarded cursor").state).toBe("discarded");
        expect(() => discarded?.value).toThrow("rolled-back transaction");
        expect(await counterSeq(fixture.projectId)).toBe(initial);
        expect(
          await env.readCommitted(
            "SELECT id FROM tasks WHERE project_id=$1 AND card_change_seq IS NOT NULL",
            [fixture.projectId],
          ),
        ).toEqual([]);
        expect(
          await env.readCommitted("SELECT task_id FROM task_card_changes WHERE project_id=$1", [
            fixture.projectId,
          ]),
        ).toEqual([]);
        if (phase === "binding") finalTail(trace, "rollback");
        else expect(trace.queries.some((query) => /WITH\s+card_input/.test(query.sql))).toBe(false);
      } finally {
        trace.restore();
      }
      expect(
        (await worker.db.transaction((tx) => demand(tx, fixture.projectId, must(taskB, "task B"))))
          .value,
      ).toBe(initial + 1);
    },
  );

  it("orders multiple project counters independently of demand order, with a positive crossed-wait witness", async () => {
    const left = await seedProjectFixture(seeder),
      right = await seedProjectFixture(seeder);
    const [leftA, leftB] = await tasksFor(left, 2),
      [rightA, rightB] = await tasksFor(right, 2);
    const initial = new Map([
      [left.projectId, await counterSeq(left.projectId)],
      [right.projectId, await counterSeq(right.projectId)],
    ]);
    const first = await actor("projects forward"),
      second = await actor("projects reverse");
    const gate = await gateCounter(first);
    const firstRun = first.db.transaction(async (tx) => [
      await demand(tx, left.projectId, must(leftA, "left A")),
      await demand(tx, right.projectId, must(rightA, "right A")),
    ]);
    const firstDone = Promise.allSettled([firstRun]);
    let secondDone: Promise<PromiseSettledResult<CursorRef[]>[]> | undefined;
    try {
      expect(await env.waitUntilBlocked(first, { operation: firstRun })).toContain(
        gate.control.pid,
      );
      const secondRun = second.db.transaction(async (tx) => [
        await demand(tx, right.projectId, must(rightB, "right B")),
        await demand(tx, left.projectId, must(leftB, "left B")),
      ]);
      secondDone = Promise.allSettled([secondRun]);
      expect(await env.waitUntilBlocked(second, { operation: secondRun })).toContain(first.pid);
      // Neither final statement may acquire the later counter ahead of the
      // earlier one, even though B registered its projects in reverse order.
      const later = must([left.projectId, right.projectId].sort().at(-1), "later project");
      await gate.control.query(
        "SELECT seq FROM project_task_card_counters WHERE project_id=$1 FOR UPDATE NOWAIT",
        [later],
      );
      await gate.release();
      const a = await firstRun,
        b = await secondRun;
      expect(a.map((ref) => ref.value)).toEqual([
        must(initial.get(left.projectId), "left initial") + 1,
        must(initial.get(right.projectId), "right initial") + 1,
      ]);
      expect(b.map((ref) => ref.value)).toEqual([
        must(initial.get(right.projectId), "right initial") + 2,
        must(initial.get(left.projectId), "left initial") + 2,
      ]);
    } finally {
      await gate.release();
      await firstDone;
      if (secondDone) await secondDone;
    }
  });

  it("keeps task pagination gapless under concurrent finalization, and repeated stamps move a task to the end", async () => {
    const fixture = await seedProjectFixture(seeder);
    const ids = await tasksFor(fixture, 12);
    const initial = await counterSeq(fixture.projectId);
    const workers = await Promise.all([actor("page 1"), actor("page 2"), actor("page 3")]);
    await Promise.all(
      ids.map((id, index) =>
        must(workers[index % workers.length], "page worker").db.transaction((tx) =>
          demand(tx, fixture.projectId, id),
        ),
      ),
    );
    const seen: number[] = [],
      seenIds: string[] = [];
    let cursor = initial;
    for (;;) {
      const page = await env.readCommitted<{ id: string; seq: string }>(
        "SELECT id,card_change_seq::text AS seq FROM tasks WHERE project_id=$1 AND card_change_seq>$2 ORDER BY card_change_seq LIMIT 3",
        [fixture.projectId, cursor],
      );
      if (page.length === 0) break;
      for (const row of page) {
        seen.push(Number(row.seq));
        seenIds.push(row.id);
      }
      cursor = Number(must(page.at(-1), "page end").seq);
    }
    expect(seen).toEqual(Array.from({ length: ids.length }, (_, i) => initial + i + 1));
    expect(new Set(seenIds)).toEqual(new Set(ids));
    const repeated = must(seenIds[0], "repeated task");
    const ref = await must(workers[0], "repeat worker").db.transaction((tx) =>
      demand(tx, fixture.projectId, repeated),
    );
    expect(ref.value).toBe(initial + ids.length + 1);
    const rows = await env.readCommitted<{ id: string }>(
      "SELECT id FROM tasks WHERE project_id=$1 ORDER BY card_change_seq",
      [fixture.projectId],
    );
    expect(rows.map((row) => row.id)).toEqual([...seenIds.slice(1), repeated]);
  });

  it("isolates a held final counter from another project and from non-key project metadata writes", async () => {
    const left = await seedProjectFixture(seeder),
      right = await seedProjectFixture(seeder);
    const [leftTask] = await tasksFor(left, 1),
      [rightTask] = await tasksFor(right, 1);
    const initialRight = await counterSeq(right.projectId);
    const first = await actor("isolated final statement"),
      other = await actor("unrelated writer");
    const gate = await gateCounter(first);
    const holding = first.db.transaction((tx) =>
      demand(tx, left.projectId, must(leftTask, "left task")),
    );
    const done = Promise.allSettled([holding]);
    try {
      expect(await env.waitUntilBlocked(first, { operation: holding })).toContain(gate.control.pid);
      await other.query("SET lock_timeout='750ms'");
      expect(
        (
          await other.db.transaction((tx) =>
            demand(tx, right.projectId, must(rightTask, "right task")),
          )
        ).value,
      ).toBe(initialRight + 1);
      await other.db.execute(
        sql`UPDATE projects SET description='metadata probe' WHERE id=${left.projectId}`,
      );
      expect(await settleState(holding)).toBe("pending");
    } finally {
      await gate.release();
      await done;
    }
    await holding;
  });
});
