import { seedTaskOwners } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { createWireframe as createNeutralElements, wireframeCopy } from "@/lib/wireframe/model";
import { tasks, taskStates } from "@/server/db/schema";
import { drainRetentionJobs } from "../helpers/drain-due-job";
import {
  associateWireframeReferencesInTransaction,
  detachRemovedWireframeReferencesInTransaction,
} from "@/server/engine/wireframe-ref-ingress";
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
    const source = await scaffoldTask(seeder.db, {
      taskStatus: "completed",
      withWorker: false,
      taskSlug: `wireframe-retention-${label}`,
    });
    await seeder.db
      .update(taskStates)
      .set({ finishedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000) })
      .where(eq(taskStates.taskId, source.taskId));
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
    const create = (id: string) =>
      createWireframe({
        db: seeder.db,
        actor: actor(),
        document: document(id),
        command: { id, requestHash: "d".repeat(64) },
        rationale: "Setup reconciliation lock order",
      });
    const [old, next] = [await create("setup-a"), await create("setup-b")].sort((a, b) =>
      a.wireframeId.localeCompare(b.wireframeId),
    );
    if (!old || !next) throw new Error("Missing setup fixtures");
    const citation = {
      kind: "author_controlled_wireframe_text" as const,
      actor: { kind: "human" as const, userId: fixture.userId },
      participationOrigin: "setup" as const,
      taskId: fixture.taskId,
    };
    await seeder.db.transaction((tx) =>
      associateWireframeReferencesInTransaction(tx, { ...citation, markdown: old.ref }),
    );
    const holder = await env.session("old setup identity holder");
    const writer = await env.session("setup identity reconciler");
    const prober = await env.session("new setup identity probe");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM wireframes WHERE id = $1 FOR NO KEY UPDATE", [
      old.wireframeId,
    ]);
    const save = writer.db.transaction(async (tx) => {
      await associateWireframeReferencesInTransaction(tx, {
        ...citation,
        previousSetupMarkdown: old.ref,
        markdown: next.ref,
      });
      return detachRemovedWireframeReferencesInTransaction(tx, {
        taskId: fixture.taskId,
        previousMarkdown: old.ref,
        nextMarkdown: next.ref,
      });
    });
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
    await expect(save).resolves.toBe(true);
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
    await associated.wait;

    const deletionRun = drainRetentionJobs(deleter.db);
    expect(await settleState(deletionRun)).toBe("pending");
    expect(await env.waitUntilBlocked(deleter)).toContain(writer.pid);
    release.release();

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

    const deletionRun = drainRetentionJobs(deleter.db);
    expect(await settleState(deletionRun)).toBe("pending");
    expect(await env.waitUntilBlocked(deleter)).toContain(holder.pid);

    const associationRun = writer.db.transaction((tx) =>
      associateWireframeReferencesInTransaction(tx, {
        kind: "author_controlled_wireframe_text",
        taskId: race.targetTaskId,
        actor: { kind: "human", userId: race.source.userId },
        markdown: race.wireframe.ref,
      }),
    );
    expect(await settleState(associationRun)).toBe("pending");
    expect(await env.waitUntilBlocked(writer)).toContain(deleter.pid);

    await holder.query("COMMIT");
    await expect(deletionRun).resolves.toMatchObject({ tasksDeleted: 1 });
    await expect(associationRun).rejects.toThrow("wireframe is unavailable");
    expect(
      await env.readCommitted<{ id: string }>("SELECT id FROM wireframes WHERE id = $1", [
        race.wireframe.wireframeId,
      ]),
    ).toHaveLength(0);
  });
});
