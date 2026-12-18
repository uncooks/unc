import { ulid } from "ulid";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  lockProjectArtifactDeletion,
  runProjectDeletionTransaction,
} from "@/server/artifacts/project-serial";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import {
  documents,
  taskAttachments,
  integrationActionReceipts,
  projectArtifactSerials,
  projectSerials,
  projects,
  tasks,
} from "@/server/db/schema";
import {
  preDeleteWave1ProjectData,
  prepareTaskDocumentsForRetention,
  wave1TaskRetentionUnpinnedSql,
} from "@/server/db/wave1-deletion";
import { createDocumentAsHuman, mcpCreateDocument } from "@/server/engine/documents";
import { deleteOrAcceptHardDeletion } from "@/server/engine/hard-deletion";
import { allocateProjectOwnedSerial } from "@/server/engine/serials";
import * as authorityGates from "@/server/runtime/authority-gate";
import { useFakeContentionClock } from "../helpers/contention-clock";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  instrumentPostgresPool,
  pgErrorInfo,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { seedSlackIntegration } from "../helpers/slack";
import { createTestRuntime } from "../helpers/runtime-fixtures";

function expectNoDeadlock(result: { status: "fulfilled" } | PromiseRejectedResult): void {
  if (result.status === "fulfilled") return;
  const error = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
  expect(pgErrorInfo(error).code).not.toBe("40P01");
  throw error;
}

/** `retried` resolves once an attempt has failed on a held task row. */
function deleteProject(session: PostgresSession, projectId: string) {
  const retried = barrier();
  let attempts = 0;
  const run = runProjectDeletionTransaction(() =>
    session.db.transaction(async (tx) => {
      attempts += 1;
      if (attempts === 2) retried.release();
      await lockProjectArtifactDeletion(tx, [projectId]);
      await preDeleteWave1ProjectData(tx, [projectId]);
      await tx.delete(tasks).where(eq(tasks.projectId, projectId));
      await tx
        .delete(projectArtifactSerials)
        .where(eq(projectArtifactSerials.projectId, projectId));
      await tx.delete(projectSerials).where(eq(projectSerials.projectId, projectId));
      await tx.delete(projects).where(eq(projects.id, projectId));
    }),
  );
  return { run, retried: retried.wait };
}

describePostgres("entity serial writers against project deletion", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "serial_delete", schema: { kind: "app" } });
    seeder = await env.session("serial-delete-seeder");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  it("rolls back an account deletion on a held runtime gate and retries without a driver error", async () => {
    const fixture = await scaffoldTask(seeder.db, { withWorker: false });
    const { runtimeId } = await createTestRuntime(seeder.db, { accountId: fixture.accountId });
    const holder = await env.session("account deletion gate holder");
    const deleter = await env.session("account deletion worker");
    const gate = vi.spyOn(authorityGates, "lockRuntimeAuthorityGates");
    const trace = instrumentPostgresPool(deleter.db.$client);
    const clock = useFakeContentionClock();
    const gateProbes = () =>
      trace.queries.filter(
        (query) => query.sql.includes("runtime_authority_gates") && /skip locked/i.test(query.sql),
      );
    const accountGraph = () =>
      env.readCommitted<{ account: boolean; task: boolean; runtime: boolean }>(
        `SELECT EXISTS(SELECT 1 FROM accounts WHERE id = $1) AS account,
                EXISTS(SELECT 1 FROM tasks WHERE id = $2) AS task,
                EXISTS(SELECT 1 FROM runtimes WHERE id = $3) AS runtime`,
        [fixture.accountId, fixture.taskId, runtimeId],
      );
    let holding = false;
    try {
      await holder.query("BEGIN");
      holding = true;
      expect(
        await holder.query(
          "SELECT runtime_id FROM runtime_authority_gates WHERE runtime_id = $1 FOR UPDATE",
          [runtimeId],
        ),
      ).toEqual([{ runtime_id: runtimeId }]);

      clock.sleep.mockImplementationOnce(async () => {
        const refusals = gate.mock.settledResults.filter((result) => result.type === "rejected");
        expect(refusals).toHaveLength(1);
        expect(refusals[0]?.value).toBeInstanceOf(RowLockBusyError);
        expect(refusals[0]?.value).toMatchObject({ code: "55P03", site: "runtime authority gate" });
        const [skipped] = gateProbes();
        expect(gateProbes()).toHaveLength(1);
        expect(skipped?.rowCount).toBe(0);
        expect(trace.queries.at(-1)).toMatchObject({
          kind: "rollback",
          transaction: skipped?.transaction,
        });
        expect(trace.queries.filter((query) => query.errorCode !== undefined)).toEqual([]);
        expect(await accountGraph()).toEqual([{ account: true, task: true, runtime: true }]);
        await holder.query("COMMIT");
        holding = false;
      });

      trace.start();
      await expect(
        deleteOrAcceptHardDeletion(deleter.db, {
          target: { kind: "account", accountId: fixture.accountId },
          actorUserId: fixture.userId,
          forceAbandonSlackCanvases: false,
          forceAbandonSlackTokens: false,
        }),
      ).resolves.toEqual({ status: "deleted" });
      expect(clock.sleep).toHaveBeenCalledOnce();
      expect(gateProbes()).toHaveLength(2);
      const [skipped, retried] = gateProbes();
      expect(retried?.transaction).not.toBe(skipped?.transaction);
      expect(retried?.rowCount).toBe(1);
      expect(trace.queries).toContainEqual(
        expect.objectContaining({ kind: "commit", transaction: retried?.transaction }),
      );
      expect(trace.queries.filter((query) => query.errorCode !== undefined)).toEqual([]);
      expect(await accountGraph()).toEqual([{ account: false, task: false, runtime: false }]);
    } finally {
      clock.restore();
      trace.restore();
      gate.mockRestore();
      if (holding) await holder.query("ROLLBACK");
      await Promise.all([holder.end(), deleter.end()]);
    }
  });

  it.each(["receipt", "attachment"] as const)(
    "retries without waiting on a survivor and rearms retention when its %s is removed",
    async (kind) => {
      const doomed = await scaffoldTask(seeder.db, { withWorker: false });
      const survivor = await scaffoldTask(seeder.db, {
        accountId: doomed.accountId,
        userId: doomed.userId,
        withWorker: false,
      });
      const referenceId = ulid();
      if (kind === "receipt") {
        const slack = await seedSlackIntegration(seeder.db, doomed);
        await seeder.db.insert(integrationActionReceipts).values({
          id: referenceId,
          accountId: doomed.accountId,
          projectId: doomed.projectId,
          accountIntegrationId: slack.integration.id,
          projectIntegrationId: slack.binding.id,
          actingTaskProjectId: survivor.projectId,
          taskId: survivor.taskId,
          authorizingUserId: doomed.userId,
          providerOperation: "fixture",
          target: "external",
          targetKind: "external",
          preparedPayloadHash: "b".repeat(64),
          idempotencyKey: referenceId,
          state: "ambiguous",
        });
      } else {
        const document = await createDocumentAsHuman(
          seeder.db,
          { projectId: doomed.projectId, userId: doomed.userId },
          {
            placement: "library",
            title: "Retention reference",
            kind: "general",
            body: "body",
            rationale: "Pin",
          },
        );
        const [stored] = await seeder.db
          .select()
          .from(documents)
          .where(eq(documents.id, document.id));
        if (!stored?.currentRevisionId) throw new Error("Document revision missing");
        await seeder.db.insert(taskAttachments).values({
          id: referenceId,
          accountId: doomed.accountId,
          sourceProjectId: doomed.projectId,
          documentId: document.id,
          kind: "document",
          independent: true,
          agentAccess: "read",
          taskProjectId: survivor.projectId,
          taskId: survivor.taskId,
          role: "reference",
          consumedRevisionId: stored.currentRevisionId,
          firstConsumedRevisionId: stored.currentRevisionId,
          grantedByUserId: doomed.userId,
        });
      }
      const [before] = await seeder.db
        .select({ unpinned: wave1TaskRetentionUnpinnedSql(sql`${tasks.id}`) })
        .from(tasks)
        .where(eq(tasks.id, survivor.taskId));
      expect(before?.unpinned).toBe(kind === "attachment");
      const holder = await env.session("surviving task holder");
      const deleter = await env.session("retention pin project deleter");
      const trace = instrumentPostgresPool(deleter.db.$client);
      const clock = useFakeContentionClock();
      let holding = false;
      async function referenceAndDue() {
        const table = kind === "receipt" ? "integration_action_receipts" : "task_attachments";
        return env.readCommitted<{ referenced: boolean; due: boolean }>(
          `SELECT EXISTS(SELECT FROM ${table} WHERE id = $1) AS referenced,
                task_data_retention_due_at IS NOT NULL AS due FROM tasks WHERE id = $2`,
          [referenceId, survivor.taskId],
        );
      }
      try {
        await holder.query("BEGIN");
        holding = true;
        await holder.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [
          survivor.taskId,
        ]);
        await holder.query("UPDATE tasks SET task_data_retention_due_at = NULL WHERE id = $1", [
          survivor.taskId,
        ]);
        clock.sleep.mockImplementationOnce(async () => {
          expect(
            trace.queries.find((query) => /for no key update nowait/i.test(query.sql))?.errorCode,
          ).toBe("55P03");
          expect(trace.queries.at(-1)?.kind).toBe("rollback");
          expect((await referenceAndDue())[0]?.referenced).toBe(true);
          await holder.query("COMMIT");
          holding = false;
        });
        trace.start();
        await deleteProject(deleter, doomed.projectId).run;
        expect(clock.sleep).toHaveBeenCalledOnce();
        expect(await referenceAndDue()).toEqual([{ referenced: false, due: true }]);
      } finally {
        clock.restore();
        trace.restore();
        if (holding) await holder.query("ROLLBACK");
        await Promise.all([holder.end(), deleter.end()]);
      }
    },
  );

  it("lets an observation writer finish from its document lock before deletion reaches serials", async () => {
    const fixture = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskSlug: "observation-delete-race",
    });
    const document = await createDocumentAsHuman(
      seeder.db,
      { projectId: fixture.projectId, userId: fixture.userId },
      {
        placement: "library",
        title: "Observed library document",
        kind: "general",
        body: "body",
        rationale: "Seed the observation owner",
      },
    );
    const writer = await env.session("observation-writer");
    const deleter = await env.session("observation-project-deleter");
    const ownerLocked = barrier();
    const reachSerial = barrier();

    const writeRun = writer.db.transaction(async (tx) => {
      await tx
        .select({ id: documents.id })
        .from(documents)
        .where(eq(documents.id, document.id))
        .for("update");
      ownerLocked.release();
      await reachSerial.wait;
      return allocateProjectOwnedSerial(tx, fixture.projectId, "observation");
    });
    await ownerLocked.wait;
    const deleteRun = deleteProject(deleter, fixture.projectId).run;
    expect(await env.waitUntilBlocked(deleter)).toContain(writer.pid);

    reachSerial.release();
    const settled = await Promise.allSettled([writeRun, deleteRun]);
    for (const result of settled) expectNoDeadlock(result);
    expect(settled[0]).toMatchObject({ status: "fulfilled", value: 1 });
    expect(
      await seeder.db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, fixture.projectId)),
    ).toEqual([]);
  });

  it("locks tasks before documents when retention races project deletion", async () => {
    const fixture = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskSlug: "retention-delete-race",
    });
    const document = await mcpCreateDocument(seeder.db, buildMcpSession(fixture, "coordinator"), {
      title: "Expiring task document",
      body: "body",
      rationale: "Seed the retention owner",
    });
    const retention = await env.session("task-retention");
    const deleter = await env.session("retention-project-deleter");
    const taskLocked = barrier();
    const reachDocuments = barrier();

    const retentionRun = retention.db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, fixture.taskId))
        .for("update");
      taskLocked.release();
      await reachDocuments.wait;
      await prepareTaskDocumentsForRetention(tx, {
        projectId: fixture.projectId,
        taskId: fixture.taskId,
      });
    });
    await taskLocked.wait;
    // Deletion never waits on the held task row: it fails NOWAIT and retries.
    const deletion = deleteProject(deleter, fixture.projectId);
    const deleteRun = deletion.run;
    await deletion.retried;

    reachDocuments.release();
    const settled = await Promise.allSettled([retentionRun, deleteRun]);
    for (const result of settled) expectNoDeadlock(result);
    expect(
      await seeder.db
        .select({ id: documents.id })
        .from(documents)
        .where(eq(documents.id, document.id)),
    ).toEqual([]);
    expect(
      await seeder.db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, fixture.projectId)),
    ).toEqual([]);
  });
});
