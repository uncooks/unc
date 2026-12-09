import { afterAll, beforeAll, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { formatArtifactRef } from "@/lib/unc-ref";
import {
  insertArtifact,
  reserveArtifactInsert,
  resolveOwnedArtifactRef,
} from "@/server/engine/artifacts";
import { artifacts, projects, taskCardChanges, tasks } from "@/server/db/schema";
import {
  lockProjectArtifactDeletion,
  runProjectDeletionTransaction,
} from "@/server/artifacts/project-serial";
import { preDeleteWave1ProjectData } from "@/server/db/wave1-deletion";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { insertTaskWithBaselineState, seedProjectFixture } from "../helpers/postgres-task-state";

describePostgres("project artifact serial under real concurrency", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "artifactserial", schema: { kind: "app" } });
    seeder = await env.session("seeder");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  it("serializes artifact callers without duplicate project refs", async () => {
    const fixture = await seedProjectFixture(seeder);
    const taskId = await insertTaskWithBaselineState(seeder, fixture, { number: 1 });
    const first = await env.session("serial-a");
    const second = await env.session("serial-b");
    const taskLocked = barrier();
    const mayInsert = barrier();
    let firstSeq = 0;
    const firstRun = first.db.transaction(async (tx) => {
      const reservation = await reserveArtifactInsert(tx, {
        projectId: fixture.projectId,
        taskId,
      });
      taskLocked.release();
      await mayInsert.wait;
      const artifact = await insertArtifact(
        tx,
        {
          id: ulid(),
          taskId,
          type: "file",
          title: "Slack attachment",
          refData: { storedPath: "/tmp/slack-proof" },
        },
        { reservation },
      );
      if (artifact.seq === null) throw new Error("artifact serial missing");
      firstSeq = artifact.seq;
    });
    await taskLocked.wait;
    let secondSeq = 0;
    const secondRun = second.db.transaction(async (tx) => {
      const reservation = await reserveArtifactInsert(tx, {
        projectId: fixture.projectId,
        taskId,
      });
      const artifact = await insertArtifact(
        tx,
        {
          id: ulid(),
          taskId,
          type: "commit",
          title: "Commit",
          refData: { sha: "a".repeat(40) },
        },
        { reservation },
      );
      if (artifact.seq === null) throw new Error("artifact serial missing");
      secondSeq = artifact.seq;
    });

    expect(await settleState(secondRun)).toBe("pending");
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    mayInsert.release();
    await Promise.all([firstRun, secondRun]);
    expect([firstSeq, secondSeq].sort((left, right) => left - right)).toEqual([1, 2]);
    const committedArtifacts = await seeder.db
      .select({ seq: artifacts.seq })
      .from(artifacts)
      .where(eq(artifacts.taskId, taskId));
    expect(
      committedArtifacts
        .map((row) => row.seq)
        .filter((seq): seq is number => seq !== null)
        .sort((left, right) => left - right),
    ).toEqual([1, 2]);
  });

  it("allocates independent serials in separate projects", async () => {
    const [firstFixture, secondFixture] = await Promise.all([
      seedProjectFixture(seeder),
      seedProjectFixture(seeder),
    ]);
    const [firstTaskId, secondTaskId] = await Promise.all([
      insertTaskWithBaselineState(seeder, firstFixture, { number: 20 }),
      insertTaskWithBaselineState(seeder, secondFixture, { number: 21 }),
    ]);
    const first = await env.session("project-serial-a");
    const second = await env.session("project-serial-b");
    const [firstArtifact, secondArtifact] = await Promise.all([
      insertArtifact(first.db, {
        id: ulid(),
        taskId: firstTaskId,
        type: "file",
        title: "First project",
        refData: { storedPath: "/tmp/first-project" },
      }),
      insertArtifact(second.db, {
        id: ulid(),
        taskId: secondTaskId,
        type: "file",
        title: "Second project",
        refData: { storedPath: "/tmp/second-project" },
      }),
    ]);
    expect(firstArtifact.seq).toBe(1);
    expect(secondArtifact.seq).toBe(1);
  });

  it("resolves only the canonical project artifact ref", async () => {
    const fixture = await seedProjectFixture(seeder);
    const taskId = await insertTaskWithBaselineState(seeder, fixture, { number: 22 });
    await seeder.query(
      `INSERT INTO artifacts
         (id, task_id, project_id, type, title, seq, ref_data)
       VALUES
         ('pg-legacy-two', $1, $2, 'file', 'historical two', 3, '{}'::jsonb),
         ('pg-project-two', $1, $2, 'file', 'project two', 2, '{}'::jsonb)`,
      [taskId, fixture.projectId],
    );
    await expect(resolveOwnedArtifactRef(seeder.db, taskId, "artifact://2")).resolves.toBeNull();
    await expect(
      resolveOwnedArtifactRef(seeder.db, taskId, formatArtifactRef(fixture.projectId, 2)),
    ).resolves.toMatchObject({ id: "pg-project-two" });
  });

  it("does not deadlock an artifact writer against project deletion", async () => {
    const fixture = await seedProjectFixture(seeder);
    const taskId = await insertTaskWithBaselineState(seeder, fixture, { number: 3 });
    await seeder.db
      .update(tasks)
      .set({ reviewNotifyDueAt: null, conditionCheckDueAt: null })
      .where(eq(tasks.id, taskId));
    const writer = await env.session("artifact-writer");
    const deleter = await env.session("project-deleter");
    const taskLocked = barrier();
    const retried = barrier();
    const mayInsert = barrier();
    const mayDelete = barrier();
    let artifactSeq = 0;
    const writeRun = writer.db.transaction(async (tx) => {
      const reservation = await reserveArtifactInsert(tx, {
        projectId: fixture.projectId,
        taskId,
      });
      taskLocked.release();
      await mayInsert.wait;
      const artifact = await insertArtifact(
        tx,
        {
          id: ulid(),
          taskId,
          type: "file",
          title: "In-flight upload",
          refData: { storedPath: "/tmp/in-flight" },
        },
        { reservation },
      );
      if (artifact.seq === null) throw new Error("artifact serial missing");
      artifactSeq = artifact.seq;
    });
    await taskLocked.wait;
    let attempts = 0;
    // Deletion fails NOWAIT on the writer's task row and retries until it commits.
    const deleteRun = runProjectDeletionTransaction(() =>
      deleter.db.transaction(async (tx) => {
        attempts += 1;
        if (attempts === 2) retried.release();
        await lockProjectArtifactDeletion(tx, [fixture.projectId]);
        await mayDelete.wait;
        await preDeleteWave1ProjectData(tx, [fixture.projectId]);
        await tx.delete(projects).where(eq(projects.id, fixture.projectId));
      }),
    );
    await retried.wait;
    expect(await settleState(deleteRun)).toBe("pending");
    mayInsert.release();
    try {
      await writeRun;
      const [due] = await seeder.db
        .select({ review: tasks.reviewNotifyDueAt, condition: tasks.conditionCheckDueAt })
        .from(tasks)
        .where(eq(tasks.id, taskId));
      expect(due?.review).toBeInstanceOf(Date);
      expect(due?.condition).toBeInstanceOf(Date);
    } finally {
      mayDelete.release();
      await deleteRun;
    }
    expect(artifactSeq).toBeGreaterThan(0);
    expect(
      await seeder.db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)),
    ).toEqual([]);
    expect(
      await seeder.db
        .select({ id: artifacts.id })
        .from(artifacts)
        .where(eq(artifacts.taskId, taskId)),
    ).toEqual([]);
    expect(
      await seeder.db
        .select({ taskId: taskCardChanges.taskId })
        .from(taskCardChanges)
        .where(eq(taskCardChanges.projectId, fixture.projectId)),
    ).toEqual([]);
  });
});
