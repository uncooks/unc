import { taskRouter } from "@/server/trpc/routers/task";
import { armForTest, RETENTION_NOW } from "../helpers/retention-due-work";
import { seedArchivedRetentionTask } from "../helpers/task-retention-due-work";
import { seedTaskOwners } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { afterAll, beforeAll, expect, it } from "vitest";
import { taskDataRetentionColumns } from "@/server/scheduler/due-work-jobs";
import { ulid } from "ulid";
import { createWireframe as createNeutralElements, wireframeCopy } from "@/lib/wireframe/model";
import { tasks } from "@/server/db/schema";
import { drainRetentionJobs } from "../helpers/drain-due-job";
import { associateWireframeReferencesInTransaction } from "@/server/engine/wireframe-ref-ingress";
import {
  createWireframe,
  reviseWireframe,
  WireframeConflictError,
} from "@/server/engine/wireframes";
import {
  createPostgresTestEnv,
  describePostgres,
  barrier,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";

describePostgres("wireframe revisions under real concurrency", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let fixture: ScaffoldResult;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "wireframes", schema: { kind: "app" } });
    seeder = await env.session("wireframe seeder");
    fixture = await scaffoldTask(seeder.db, { withWorker: false, requirePlanApproval: false });
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  function document(title: string) {
    const elements = createNeutralElements();
    const root = elements[0];
    if (!root) throw new Error("wireframe fixture has no root");
    root.name = title;
    return wireframeCopy(elements);
  }

  function actor() {
    return {
      kind: "human" as const,
      projectId: fixture.projectId,
      userId: fixture.userId,
    };
  }

  async function retentionFixture(label: string) {
    const source = await seedArchivedRetentionTask(seeder.db, "completed", {
      taskSlug: `wireframe-retention-${label}`,
    });
    const targetTaskId = ulid();
    await seeder.db.insert(tasks).values(
      withTaskExecutionPolicy({
        id: targetTaskId,
        projectId: source.projectId,
        workflowId: source.workflowId,
        number: 2,
        slug: `wf-ret-${label}`,
        title: "Wireframe retention target",
        content: "Cite the source wireframe",
        requirePlanApproval: false,
        createdBy: source.userId,
      }),
    );
    await seedTaskOwners(seeder.db);
    const wireframe = await createWireframe({
      db: seeder.db,
      actor: { kind: "human", projectId: source.projectId, userId: source.userId },
      document: document(`Retention ${label}`),
      command: { id: `wireframe-retention-${label}`, requestHash: "8".repeat(64) },
      rationale: "Retention race",
      sourceTaskId: source.taskId,
    });
    await armForTest(seeder.db, taskDataRetentionColumns, source.taskId);
    expect(
      await env.readCommitted(
        "SELECT id FROM tasks WHERE id=$1 AND task_data_retention_due_at <= $2 AND task_data_retention_claim_token IS NULL",
        [source.taskId, RETENTION_NOW],
      ),
    ).toEqual([{ id: source.taskId }]);
    return { source, targetTaskId, wireframe };
  }

  it("allows one winner when two sessions revise the same exact base", async () => {
    const base = await createWireframe({
      db: seeder.db,
      actor: actor(),
      document: document("Concurrent base"),
      command: { id: "wireframe-cas-create", requestHash: "1".repeat(64) },
      rationale: "Create a shared base",
    });
    const holder = await env.session("wireframe CAS holder");
    const first = await env.session("wireframe CAS first");
    const second = await env.session("wireframe CAS second");

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM wireframes WHERE id = $1 FOR UPDATE", [base.wireframeId]);

    const firstRun = reviseWireframe({
      db: first.db,
      actor: actor(),
      baseRef: base.ref,
      document: document("First contender"),
      command: { id: "wireframe-cas-first", requestHash: "2".repeat(64) },
      rationale: "First concurrent revision",
    });
    expect(await settleState(firstRun)).toBe("pending");
    expect(await env.waitUntilBlocked(first)).toContain(holder.pid);

    const secondRun = reviseWireframe({
      db: second.db,
      actor: actor(),
      baseRef: base.ref,
      document: document("Second contender"),
      command: { id: "wireframe-cas-second", requestHash: "3".repeat(64) },
      rationale: "Second concurrent revision",
    });
    expect(await settleState(secondRun)).toBe("pending");
    expect(await env.waitUntilBlocked(second)).not.toHaveLength(0);

    await holder.query("COMMIT");
    const attempts = await Promise.allSettled([firstRun, secondRun]);
    const winners = attempts.filter(
      (attempt): attempt is PromiseFulfilledResult<Awaited<typeof firstRun>> =>
        attempt.status === "fulfilled",
    );
    const losers = attempts.filter(
      (attempt): attempt is PromiseRejectedResult => attempt.status === "rejected",
    );
    expect(winners).toHaveLength(1);
    expect(winners[0]?.value.version).toBe(2);
    expect(losers).toHaveLength(1);
    expect(losers[0]?.reason).toBeInstanceOf(WireframeConflictError);

    const rows = await env.readCommitted<{ version: number; title: string }>(
      `SELECT r.version, w.title
         FROM wireframes w
         JOIN wireframe_revisions r ON r.wireframe_id = w.id
        WHERE w.id = $1
        ORDER BY r.version`,
      [base.wireframeId],
    );
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.version)).toEqual([1, 2]);
    expect(rows[1]?.title).toBe(winners[0]?.value.title);
  });

  it("returns a completed command before taking the stale base CAS lock", async () => {
    const base = await createWireframe({
      db: seeder.db,
      actor: actor(),
      document: document("Replay base"),
      command: { id: "wireframe-replay-create", requestHash: "4".repeat(64) },
      rationale: "Create replay base",
    });
    const command = { id: "wireframe-replay-revise", requestHash: "5".repeat(64) };
    const completed = await reviseWireframe({
      db: seeder.db,
      actor: actor(),
      baseRef: base.ref,
      document: document("Replay winner"),
      command,
      rationale: "Complete the command",
    });
    const holder = await env.session("wireframe replay holder");
    const replay = await env.session("wireframe replay caller");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM wireframes WHERE id = $1 FOR UPDATE", [base.wireframeId]);

    const replayRun = reviseWireframe({
      db: replay.db,
      actor: actor(),
      baseRef: base.ref,
      document: document("Replay winner"),
      command,
      rationale: "Complete the command",
    });
    await expect(replayRun).resolves.toMatchObject({ id: completed.id, ref: completed.ref });
    await env.assertNotBlocked(replay);
    await holder.query("COMMIT");
  });

  it("allocates distinct project serials to concurrent creates", async () => {
    const holder = await env.session("wireframe serial holder");
    const first = await env.session("wireframe serial first");
    const second = await env.session("wireframe serial second");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [fixture.projectId]);

    const firstRun = createWireframe({
      db: first.db,
      actor: actor(),
      document: document("Serial first"),
      command: { id: "wireframe-serial-first", requestHash: "6".repeat(64) },
      rationale: "Concurrent create",
    });
    expect(await settleState(firstRun)).toBe("pending");
    expect(await env.waitUntilBlocked(first)).toContain(holder.pid);

    const secondRun = createWireframe({
      db: second.db,
      actor: actor(),
      document: document("Serial second"),
      command: { id: "wireframe-serial-second", requestHash: "7".repeat(64) },
      rationale: "Concurrent create",
    });
    expect(await settleState(secondRun)).toBe("pending");
    expect(await env.waitUntilBlocked(second)).not.toHaveLength(0);

    await holder.query("COMMIT");
    const created = await Promise.all([firstRun, secondRun]);
    const seqs = created
      .map((item) => Number(/\/wireframe\/(\d+)$/.exec(item.wire)?.[1]))
      .sort((left, right) => left - right);
    expect(seqs.every(Number.isSafeInteger)).toBe(true);
    expect(seqs[1]).toBe((seqs[0] ?? 0) + 1);
    expect(new Set(created.map((item) => item.ref)).size).toBe(2);
  });

  it("locks a removed setup identity before a newly cited one in identity order", async () => {
    const setup = await scaffoldTask(seeder.db, {
      repository: false,
      taskStatus: "created",
      withWorker: false,
    });
    const create = (id: string) =>
      createWireframe({
        db: seeder.db,
        actor: { kind: "human", projectId: setup.projectId, userId: setup.userId },
        document: document(id),
        command: { id, requestHash: "d".repeat(64) },
        rationale: "Setup reconciliation lock order",
      });
    const [old, next] = [await create("setup-a"), await create("setup-b")].sort((a, b) =>
      a.wireframeId.localeCompare(b.wireframeId),
    );
    if (!old || !next) throw new Error("Missing setup fixtures");
    const edit = (connection: PostgresSession, content: string) =>
      taskRouter
        .createCaller({
          db: connection.db,
          session: { user: { id: setup.userId }, session: {} },
        } as never)
        .update({ projectId: setup.projectId, taskId: setup.taskId, content });
    await edit(seeder, old.ref);
    const holder = await env.session("old setup identity holder");
    const writer = await env.session("setup identity reconciler");
    const prober = await env.session("new setup identity probe");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM wireframes WHERE id = $1 FOR NO KEY UPDATE", [
      old.wireframeId,
    ]);
    const save = edit(writer, next.ref);
    try {
      expect(await env.waitUntilBlocked(writer)).toContain(holder.pid);
      await expect(
        prober.query("SELECT id FROM wireframes WHERE id = $1 FOR NO KEY UPDATE NOWAIT", [
          next.wireframeId,
        ]),
      ).resolves.toEqual([{ id: next.wireframeId }]);
    } finally {
      await holder.query("COMMIT");
      await save;
    }
    expect(
      await env.readCommitted(
        "SELECT wireframe_id FROM task_attachments WHERE task_id = $1 AND wireframe_role = 'participation' AND setup AND revoked_at IS NULL",
        [setup.taskId],
      ),
    ).toEqual([{ wireframe_id: next.wireframeId }]);
  });

  it("preserves the identity when a racing task association locks it first", async () => {
    const race = await retentionFixture("attach-wins");
    const writer = await env.session("wireframe retention attach winner");
    const deleter = await env.session("wireframe retention blocked delete");
    const associated = barrier();
    const release = barrier();

    const associationRun = writer.db.transaction(async (tx) => {
      const result = await associateWireframeReferencesInTransaction(tx, {
        kind: "author_controlled_wireframe_text",
        taskId: race.targetTaskId,
        actor: { kind: "human", userId: race.source.userId },
        markdown: race.wireframe.ref,
      });
      associated.release();
      await release.wait;
      return result;
    });
    const settled: Promise<object>[] = [Promise.allSettled([associationRun])];
    let deletionRun;
    try {
      await Promise.race([
        associated.wait,
        associationRun.then(() => {
          throw new Error("Missing association gate");
        }),
      ]);
      deletionRun = drainRetentionJobs(deleter.db, RETENTION_NOW);
      settled.push(Promise.allSettled([deletionRun]));
      expect(await settleState(deletionRun)).toBe("pending");
      expect(await env.waitUntilBlocked(deleter, { operation: deletionRun })).toContain(writer.pid);
    } finally {
      release.release();
      await Promise.all(settled);
    }

    await expect(associationRun).resolves.toMatchObject([
      { wireframeId: race.wireframe.wireframeId },
    ]);
    await expect(deletionRun).resolves.toMatchObject({ tasksDeleted: 1 });
    expect(
      await env.readCommitted<{ id: string }>("SELECT id FROM wireframes WHERE id = $1", [
        race.wireframe.wireframeId,
      ]),
    ).toHaveLength(1);
    expect(
      await env.readCommitted<{ task_id: string }>(
        "SELECT task_id FROM task_attachments WHERE wireframe_id = $1",
        [race.wireframe.wireframeId],
      ),
    ).toEqual([{ task_id: race.targetTaskId }]);
  });

  it("deletes the identity when retention locks it before a racing association", async () => {
    const race = await retentionFixture("delete-wins");
    const holder = await env.session("wireframe retention cursor holder");
    const deleter = await env.session("wireframe retention delete winner");
    const writer = await env.session("wireframe retention blocked attach");

    await seeder.query(`
      CREATE FUNCTION test_block_wireframe_retention_card() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.kind = 'delete' THEN
          PERFORM pg_advisory_xact_lock(2736001);
        END IF;
        RETURN NEW;
      END
      $$
    `);
    await seeder.query(`
      CREATE TRIGGER test_block_wireframe_retention_card
      BEFORE INSERT ON task_card_changes
      FOR EACH ROW EXECUTE FUNCTION test_block_wireframe_retention_card()
    `);
    await holder.query("BEGIN");
    await holder.query("SELECT pg_advisory_xact_lock($1)", [2736001]);

    const deletionRun = drainRetentionJobs(deleter.db, RETENTION_NOW);
    const settled: Promise<object>[] = [Promise.allSettled([deletionRun])];
    let associationRun;
    try {
      expect(await settleState(deletionRun)).toBe("pending");
      expect(await env.waitUntilBlocked(deleter, { operation: deletionRun })).toContain(holder.pid);
      associationRun = writer.db.transaction((tx) =>
        associateWireframeReferencesInTransaction(tx, {
          kind: "author_controlled_wireframe_text",
          taskId: race.targetTaskId,
          actor: { kind: "human", userId: race.source.userId },
          markdown: race.wireframe.ref,
        }),
      );
      settled.push(Promise.allSettled([associationRun]));
      expect(await settleState(associationRun)).toBe("pending");
      expect(await env.waitUntilBlocked(writer, { operation: associationRun })).toContain(
        deleter.pid,
      );
    } finally {
      await holder.query("COMMIT");
      await Promise.all(settled);
    }
    await expect(deletionRun).resolves.toMatchObject({ tasksDeleted: 1 });
    await expect(associationRun).rejects.toThrow("wireframe is unavailable");
    expect(
      await env.readCommitted<{ id: string }>("SELECT id FROM wireframes WHERE id = $1", [
        race.wireframe.wireframeId,
      ]),
    ).toHaveLength(0);
  });
});
