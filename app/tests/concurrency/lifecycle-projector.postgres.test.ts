import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { events, taskStates } from "@/server/db/schema";
import {
  appendAndProjectTaskLifecycle,
  LifecycleDuplicateError,
  LifecyclePredecessorConflictError,
  loadTaskLifecycleDedupeWinner,
} from "@/server/lifecycle/projector";
import { scaffoldTask } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

describePostgres("atomic lifecycle append under real concurrency", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "lifecycle_append", schema: { kind: "app" } });
    seeder = await env.session("lifecycle-seeder");
    await seeder.query(`
      CREATE TABLE lifecycle_effect_probe (
        task_id text NOT NULL,
        effect_key text NOT NULL,
        PRIMARY KEY (task_id, effect_key)
      )
    `);
    await seeder.query(`
      CREATE TABLE lifecycle_domain_owner (
        task_id text PRIMARY KEY,
        value text NOT NULL
      )
    `);
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  async function seedSubject(label: string) {
    const fixture = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskStatus: "created",
      taskSlug: `${label}-${crypto.randomUUID().slice(0, 8)}`,
    });
    const [scaffoldState] = await seeder.db
      .select({
        lastLifecycleEventId: taskStates.lastLifecycleEventId,
        lastLifecycleSubjectKind: taskStates.lastLifecycleSubjectKind,
        phase: taskStates.phase,
        cycle: taskStates.cycle,
      })
      .from(taskStates)
      .where(eq(taskStates.taskId, fixture.taskId))
      .limit(1);
    if (!scaffoldState?.lastLifecycleEventId) {
      throw new Error("scaffold task has no TaskCreated lifecycle head");
    }
    expect(scaffoldState).toMatchObject({
      phase: "setup",
      cycle: 1,
      lastLifecycleSubjectKind: "task",
    });
    await seeder.query("INSERT INTO lifecycle_domain_owner (task_id, value) VALUES ($1, 'ready')", [
      fixture.taskId,
    ]);
    return { fixture, baseline: { event: { id: scaffoldState.lastLifecycleEventId } } };
  }

  it("returns one same-dedupe winner with one effect and one publication intent", async () => {
    const { fixture, baseline } = await seedSubject("same-dedupe");
    const first = await env.session("dedupe-first");
    const second = await env.session("dedupe-second");
    const entered = barrier();
    const release = barrier();
    const input = {
      taskId: fixture.taskId,
      dedupeKey: "same-dedupe:planning",
      previousLifecycleEventId: baseline.event.id,
      source: "system" as const,
      payload: { type: "TaskPlanningStarted" as const, cycle: 1 },
    };

    const firstRun = first.db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        ...input,
        lockOwners: async (ownerTx) => {
          await ownerTx.execute(
            sql`SELECT task_id FROM lifecycle_domain_owner
                WHERE task_id = ${fixture.taskId} FOR UPDATE`,
          );
          return {
            currentPlanId: null,
            activePlanValidationRoundId: null,
            currentResultId: null,
            currentResultAttemptId: null,
            activeResultValidationRoundId: null,
            currentRepositoryHead: null,
          };
        },
        onApplied: async (effectTx) => {
          await effectTx.execute(
            sql`INSERT INTO lifecycle_effect_probe (task_id, effect_key)
                VALUES (${fixture.taskId}, 'planning')`,
          );
          entered.release();
          await release.wait;
          return { value: undefined, taskViewsChanged: false };
        },
      }),
    );
    await Promise.race([
      entered.wait,
      firstRun.then((result) => {
        throw new Error(
          `same-dedupe winner committed before its lifecycle effect ran: applied=${String(result.applied)} projection=${String(result.projectionChanged)}`,
        );
      }),
    ]);
    const secondRun = second.db.transaction(async (tx) => {
      await tx.execute(
        sql`INSERT INTO lifecycle_effect_probe (task_id, effect_key)
            VALUES (${fixture.taskId}, 'dedupe-loser-prewrite')`,
      );
      return appendAndProjectTaskLifecycle(tx, {
        ...input,
        lockOwners: async (ownerTx) => {
          await ownerTx.execute(
            sql`SELECT task_id FROM lifecycle_domain_owner
                WHERE task_id = ${fixture.taskId} FOR UPDATE`,
          );
          return {
            currentPlanId: null,
            activePlanValidationRoundId: null,
            currentResultId: null,
            currentResultAttemptId: null,
            activeResultValidationRoundId: null,
            currentRepositoryHead: null,
          };
        },
        onApplied: async (effectTx) => {
          await effectTx.execute(
            sql`INSERT INTO lifecycle_effect_probe (task_id, effect_key)
                VALUES (${fixture.taskId}, 'planning')`,
          );
          return { value: undefined, taskViewsChanged: false };
        },
      });
    });

    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    expect(await settleState(secondRun)).toBe("pending");
    release.release();
    const firstResult = await firstRun;
    await expect(secondRun).rejects.toBeInstanceOf(LifecycleDuplicateError);
    expect(firstResult.status).toBe("inserted");
    expect(firstResult.publicationIntent).not.toBeNull();
    const [stored] = await seeder.db
      .select({
        lifecycleVersion: taskStates.lifecycleVersion,
        cycle: taskStates.cycle,
        phase: taskStates.phase,
        planGate: taskStates.planGate,
        head: taskStates.lastLifecycleEventId,
        subjectKind: taskStates.lastLifecycleSubjectKind,
        updatedAt: taskStates.projectionUpdatedAt,
      })
      .from(taskStates)
      .where(eq(taskStates.taskId, fixture.taskId));
    expect(stored).toEqual({
      lifecycleVersion: 1,
      cycle: 1,
      phase: "plan",
      planGate: "authoring",
      head: firstResult.event.id,
      subjectKind: "task",
      updatedAt: firstResult.event.createdAt,
    });
    const winner = await loadTaskLifecycleDedupeWinner(seeder.db, input);
    expect(winner.id).toBe(firstResult.event.id);
    const eventRows = await env.readCommitted<{ n: string }>(
      "SELECT count(*)::text AS n FROM events WHERE task_id = $1 AND dedupe_key = $2",
      [fixture.taskId, input.dedupeKey],
    );
    const effectRows = await env.readCommitted<{ n: string }>(
      "SELECT count(*)::text AS n FROM lifecycle_effect_probe WHERE task_id = $1 AND effect_key IN ('planning', 'dedupe-loser-prewrite')",
      [fixture.taskId],
    );
    expect(eventRows[0]?.n).toBe("1");
    expect(effectRows[0]?.n).toBe("1");

    await Promise.all([first.end(), second.end()]);
  });

  it("admits one same-predecessor winner and rolls the loser back before effects", async () => {
    const { fixture, baseline } = await seedSubject("same-predecessor");
    const planning = await seeder.db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId: fixture.taskId,
        dedupeKey: "same-predecessor:planning",
        previousLifecycleEventId: baseline.event.id,
        source: "system",
        payload: { type: "TaskPlanningStarted", cycle: 1 },
      }),
    );
    const first = await env.session("predecessor-first");
    const second = await env.session("predecessor-second");
    const entered = barrier();
    const release = barrier();

    const firstRun = first.db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId: fixture.taskId,
        dedupeKey: "same-predecessor:plan-1",
        previousLifecycleEventId: planning.event.id,
        source: "agent",
        payload: { type: "PlanSubmitted", cycle: 1, planId: "plan-1" },
        lockOwners: async (ownerTx) => {
          await ownerTx.execute(
            sql`SELECT task_id FROM lifecycle_domain_owner
                WHERE task_id = ${fixture.taskId} FOR UPDATE`,
          );
          return {
            currentPlanId: null,
            activePlanValidationRoundId: null,
            currentResultId: null,
            currentResultAttemptId: null,
            activeResultValidationRoundId: null,
            currentRepositoryHead: null,
          };
        },
        onApplied: async (effectTx) => {
          await effectTx.execute(
            sql`INSERT INTO lifecycle_effect_probe (task_id, effect_key)
                VALUES (${fixture.taskId}, 'plan-1')`,
          );
          entered.release();
          await release.wait;
          return { value: undefined, taskViewsChanged: false };
        },
      }),
    );
    await Promise.race([
      entered.wait,
      firstRun.then((result) => {
        throw new Error(
          `same-predecessor winner committed before its lifecycle effect ran: applied=${String(result.applied)} projection=${String(result.projectionChanged)}`,
        );
      }),
    ]);
    const secondRun = second.db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId: fixture.taskId,
        dedupeKey: "same-predecessor:plan-2",
        previousLifecycleEventId: planning.event.id,
        source: "agent",
        payload: { type: "PlanSubmitted", cycle: 1, planId: "plan-2" },
        lockOwners: async (ownerTx) => {
          await ownerTx.execute(
            sql`SELECT task_id FROM lifecycle_domain_owner
                WHERE task_id = ${fixture.taskId} FOR UPDATE`,
          );
          return {
            currentPlanId: null,
            activePlanValidationRoundId: null,
            currentResultId: null,
            currentResultAttemptId: null,
            activeResultValidationRoundId: null,
            currentRepositoryHead: null,
          };
        },
        onApplied: async (effectTx) => {
          await effectTx.execute(
            sql`INSERT INTO lifecycle_effect_probe (task_id, effect_key)
                VALUES (${fixture.taskId}, 'plan-2')`,
          );
          return { value: undefined, taskViewsChanged: false };
        },
      }),
    );
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    release.release();
    const firstResult = await firstRun;
    await expect(secondRun).rejects.toBeInstanceOf(LifecyclePredecessorConflictError);

    expect(firstResult.status).toBe("inserted");
    expect(firstResult.publicationIntent).not.toBeNull();
    const [stored] = await seeder.db
      .select({
        lifecycleVersion: taskStates.lifecycleVersion,
        cycle: taskStates.cycle,
        phase: taskStates.phase,
        planGate: taskStates.planGate,
        head: taskStates.lastLifecycleEventId,
        subjectKind: taskStates.lastLifecycleSubjectKind,
        updatedAt: taskStates.projectionUpdatedAt,
      })
      .from(taskStates)
      .where(eq(taskStates.taskId, fixture.taskId));
    expect(stored).toEqual({
      lifecycleVersion: 1,
      cycle: 1,
      phase: "plan",
      planGate: "awaiting_user",
      head: firstResult.event.id,
      subjectKind: "task",
      updatedAt: firstResult.event.createdAt,
    });
    const lifecycleRows = await seeder.db
      .select({ id: events.id })
      .from(events)
      .where(
        and(eq(events.lifecycleTaskId, fixture.taskId), eq(events.lifecycleSubjectKind, "task")),
      );
    expect(lifecycleRows).toHaveLength(3);
    const effectRows = await env.readCommitted<{ effect_key: string }>(
      "SELECT effect_key FROM lifecycle_effect_probe WHERE task_id = $1",
      [fixture.taskId],
    );
    expect(effectRows.map((row) => row.effect_key)).toEqual(["plan-1"]);

    await Promise.all([first.end(), second.end()]);
  });
});
