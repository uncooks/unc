import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { desc, eq, sql } from "drizzle-orm";
import { decodeTime } from "ulid";
import { events, projects } from "@/server/db/schema";
import type { EventPayloadJson } from "@/server/db/json-types";
import type { AppDb } from "@/server/db/client";
import { setTaskEventClockForTest, taskEventIdSql } from "@/server/engine/event-id";
import { resolveTaskSnapshot } from "@/server/engine/task-views";
import { readUiCatchUpEvents } from "@/server/ui/catch-up";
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
import { must } from "../helpers/assert";

/**
 * The certified resume cursor under real commit order: event ids take their
 * time from the inserting statement's DB clock, floored by the task's newest
 * id, and the replay certifies `min(head, H)` where H sits below every open
 * transaction's start.
 */
describePostgres("certified resume cursor under real commit order", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let fixture: ProjectFixture;
  let taskNumber = 0;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "resume-horizon", schema: { kind: "app" } });
    seeder = await env.session("seeder");
    fixture = await seedProjectFixture(seeder);
  }, 180_000);

  afterEach(() => {
    setTaskEventClockForTest(null);
  });

  afterAll(async () => {
    await env.destroy();
  });

  /** The creation card carries the committed view version a snapshot reads. */
  const newTask = () =>
    insertTaskWithBaselineState(seeder, fixture, {
      number: (taskNumber += 1),
      preserveCreationCard: true,
    });

  type Writer = Pick<PostgresSession["db"], "insert">;
  async function insertEvent(db: Writer, taskId: string, payload: EventPayloadJson) {
    const [row] = await db
      .insert(events)
      .values({
        id: taskEventIdSql(taskId),
        taskId,
        agentId: null,
        eventType: payload.type,
        source: "runtime",
        payload,
      })
      .returning();
    return must(row, "inserted event");
  }
  const chat = (text: string): EventPayloadJson => ({ type: "UserChat", userId: "system", text });
  const replay = (db: AppDb, taskId: string, after: string | null) =>
    readUiCatchUpEvents(db, { taskId, after, verbosity: "verbose" });

  it("certifies a cursor below a row that commits after a higher-id row", async () => {
    const taskId = await newTask();
    const late = await env.session("late writer");
    const early = await env.session("early writer");
    const reader = await env.session("reader");
    const inserted = barrier();
    const mayCommit = barrier();
    let e2 = "";
    const lateRun = late.db.transaction(async (tx) => {
      e2 = (await insertEvent(tx, taskId, chat("E2"))).id;
      inserted.release();
      await mayCommit.wait;
    });
    void Promise.allSettled([lateRun]);
    try {
      await inserted.wait;
      // E1 commits first but its id sorts above the still-open E2.
      const e1 = (await insertEvent(early.db, taskId, chat("E1"))).id;
      expect(e1 > e2).toBe(true);

      const first = await replay(reader.db, taskId, null);
      const ids = first.rows.map((row) => row.id);
      expect(ids).toContain(e1);
      expect(ids).not.toContain(e2);
      const horizon = must(first.horizon, "certified horizon");
      expect(horizon < e2).toBe(true);
      expect(first.head).toBe(e1);

      mayCommit.release();
      await lateRun;
      expect((await replay(reader.db, taskId, e1)).rows.map((row) => row.id)).not.toContain(e2);
      expect((await replay(reader.db, taskId, horizon)).rows.map((row) => row.id)).toEqual(
        expect.arrayContaining([e1, e2]),
      );
    } finally {
      mayCommit.release();
      await settleState(lateRun);
    }
  });

  it("keeps an in-flight row above the horizon when the DB clock steps back below its transaction start", async () => {
    const taskId = await newTask();
    const writerA = await env.session("stepped-back writer");
    const writerB = await env.session("later writer");
    const reader = await env.session("reader");
    const [head] = await seeder.db
      .select({ id: events.id })
      .from(events)
      .where(eq(events.taskId, taskId))
      .orderBy(desc(events.id))
      .limit(1);
    const headMs = decodeTime(must(head, "task head").id);
    // A opens strictly after the head's millisecond plus room for two stepped-back clocks.
    await seeder.db.execute(
      sql.raw(
        `DO $$ BEGIN WHILE clock_timestamp() < to_timestamp(${headMs + 20} / 1000.0) LOOP END LOOP; END $$`,
      ),
    );
    const inserted = barrier();
    const mayCommit = barrier();
    let a = "";
    const aRun = writerA.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1`);
      // The DB clock steps back below A's transaction start (but above the head).
      setTaskEventClockForTest(headMs + 5);
      a = (await insertEvent(tx, taskId, chat("A"))).id;
      inserted.release();
      await mayCommit.wait;
    });
    void Promise.allSettled([aRun]);
    try {
      await inserted.wait;
      setTaskEventClockForTest(headMs + 10);
      const b = (await insertEvent(writerB.db, taskId, chat("B"))).id;
      setTaskEventClockForTest(null);
      expect(b > a).toBe(true);

      const first = await replay(reader.db, taskId, null);
      expect(first.rows.map((row) => row.id)).not.toContain(a);
      const horizon = must(first.horizon, "certified horizon");
      expect(horizon < a).toBe(true);

      mayCommit.release();
      await aRun;
      expect((await replay(reader.db, taskId, horizon)).rows.map((row) => row.id)).toContain(a);
    } finally {
      setTaskEventClockForTest(null);
      mayCommit.release();
      await settleState(aRun);
    }
  });

  it("mints a serialized writer's id above the row it waited on, even with its clock stepped back", async () => {
    const taskId = await newTask();
    const first = await env.session("first-started writer");
    const holder = await env.session("lock holder");
    const started = barrier();
    const mayLock = barrier();
    const locked = barrier();
    const mayInsert = barrier();
    const holderInserted = barrier();
    const mayCommit = barrier();
    let waiterId = "";
    const waiterRun = first.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1`);
      started.release();
      await mayLock.wait;
      await tx.execute(sql`SELECT id FROM tasks WHERE id = ${taskId} FOR UPDATE`);
      waiterId = (await insertEvent(tx, taskId, chat("A"))).id;
    });
    void Promise.allSettled([waiterRun]);
    let holderId = "";
    const holderRun = holder.db.transaction(async (tx) => {
      await started.wait;
      await tx.execute(sql`SELECT id FROM tasks WHERE id = ${taskId} FOR UPDATE`);
      locked.release();
      await mayInsert.wait;
      holderId = (await insertEvent(tx, taskId, chat("B"))).id;
      holderInserted.release();
      await mayCommit.wait;
    });
    void Promise.allSettled([holderRun]);
    try {
      await locked.wait;
      mayLock.release();
      await env.waitUntilBlocked(first, { operation: waiterRun });
      mayInsert.release();
      await holderInserted.wait;
      // The waiter's statement clock reads an hour before the holder's row. It is
      // pinned before the holder commits: the commit wakes the waiter, whose
      // insert can be built before the holder's commit resolves here.
      setTaskEventClockForTest(decodeTime(holderId) - 3_600_000);
      mayCommit.release();
      await holderRun;
      await waiterRun;
      expect(waiterId > holderId).toBe(true);
      expect(decodeTime(waiterId)).toBe(decodeTime(holderId) + 1);
    } finally {
      started.release();
      mayLock.release();
      mayInsert.release();
      mayCommit.release();
      await settleState(holderRun);
      await settleState(waiterRun);
    }
  });

  it("reports a replay head at or above the snapshot target when a final message sorts below its delta", async () => {
    const taskId = await newTask();
    const finalizer = await env.session("finalizer");
    const streamer = await env.session("streamer");
    const reader = await env.session("snapshot reader");
    const inserted = barrier();
    const mayCommit = barrier();
    let finalId = "";
    const finalRun = finalizer.db.transaction(async (tx) => {
      finalId = (
        await insertEvent(tx, taskId, {
          type: "AgentMessage",
          agentId: "0",
          responseId: 7,
          text: "final",
        })
      ).id;
      inserted.release();
      await mayCommit.wait;
    });
    void Promise.allSettled([finalRun]);
    try {
      await inserted.wait;
      const delta = await insertEvent(streamer.db, taskId, {
        type: "AgentResponseDelta",
        agentId: "0",
        responseId: 7,
        delta: "fin",
      });
      mayCommit.release();
      await finalRun;
      expect(delta.id > finalId).toBe(true);

      const db = reader.db;
      const caughtUp = await replay(db, taskId, null);
      const ids = caughtUp.rows.map((row) => row.id);
      expect(ids).toContain(finalId);
      expect(ids).not.toContain(delta.id);
      const project = must(
        (await db.select().from(projects).where(eq(projects.id, fixture.projectId)))[0],
        "project",
      );
      const snapshot = await resolveTaskSnapshot(
        db,
        project,
        { id: taskId, projectId: fixture.projectId },
        fixture.userId,
      );
      const target = must(snapshot.latestEventId, "snapshot target");
      expect(must(caughtUp.head, "replay head") >= target).toBe(true);
    } finally {
      mayCommit.release();
      await settleState(finalRun);
    }
  });
});
