import { createRemoteDeletion } from "@/server/engine/remote-deletion";
import { repositoryDeletionOwner } from "@/server/engine/repository-deletion";
import * as canvasCleanup from "@/server/integrations/slack/canvas-mirror";
import { lockCanvasTaskInTransaction } from "@/server/integrations/slack/canvas-lock";
import { lockRemoteCoverage } from "@/server/git/remote-connection";
import { prepareHardDelete } from "@/server/engine/hard-delete";
import * as slackTeardown from "@/server/integrations/slack/teardown";
import { ulid } from "ulid";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  lockProjectArtifactDeletion,
  runProjectDeletionTransaction,
} from "@/server/artifacts/project-serial";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import {
  accountIntegrations,
  documents,
  taskAttachments,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  members,
  hardDeletionRequests,
  projectHookCleanups,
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
import { createRemoteDeletion } from "@/server/engine/remote-deletion";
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
import { unverifiedPat } from "../helpers/secrets";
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

  it("takes Canvas advisory locks before deletion coverage during an observation commit", async () => {
    const { accountId, projectId, taskId } = await scaffoldTask(seeder.db, { withWorker: false });
    const observer = await env.session("Canvas observer");
    const deletion = await env.session("remote deletion");
    const entered = barrier(),
      release = barrier();
    const observation = observer.db.transaction(async (tx) => {
      await lockCanvasTaskInTransaction(tx, taskId);
      entered.release();
      await release.wait;
      await tx.execute(sql`select id from accounts where id=${accountId} for share nowait`);
    });
    await entered.wait;
    let covered = false;
    const preparing = deletion.db.transaction((tx) =>
      prepareHardDelete(tx, {
        taskIds: [],
        projectIds: [projectId],
        afterCanvasLocks: async (locked) => {
          await lockRemoteCoverage(locked, accountId, { deletionOwned: true });
          covered = true;
        },
      }),
    );
    const settled = Promise.allSettled([observation, preparing]);
    try {
      await env.waitUntilBlockedBy([deletion], observer);
      expect(covered).toBe(false);
    } finally {
      release.release();
      for (const result of await settled) expectNoDeadlock(result);
    }
    expect(covered).toBe(true);
  });

  it.each(["account", "project"] as const)(
    "resumes %s deletion after credential contention",
    async (kind) => {
      const db = seeder.db;
      const { accountId, projectId, userId, taskId } = await scaffoldTask(db, {
        withWorker: false,
      });
      await db.execute(
        sql`update agents set worktree_path='', runtime_id=null, session_id=null, pid=null, turn_incarnation_id=null where task_id=${taskId}`,
      );
      await db.update(members).set({ role: "owner" }).where(eq(members.userId, userId));
      const pat = unverifiedPat(accountId);
      await db.insert(accountIntegrations).values(pat);
      const target = kind === "account" ? { kind, accountId } : { kind, projectId, accountId };
      const request = eq(hardDeletionRequests.id, kind === "account" ? accountId : projectId);
      const read = async () => (await db.select().from(hardDeletionRequests).where(request))[0];
      const reconcile = vi.fn(() => Promise.resolve(null));
      const service = createRemoteDeletion(db, {
        pending: () => Promise.resolve(false),
        claim: () => Promise.resolve(null),
        reconcile,
        settle: () => Promise.resolve({ kind: "settled" as const }),
        settled: () => Promise.resolve(true),
      });
      const resume = async () => {
        await db
          .update(hardDeletionRequests)
          .set({ dueAt: new Date(1) })
          .where(request);
        const [job] = await service.job.claim(db, { limit: 1 });
        if (!job) throw new Error("Missing scheduled retry");
        await service.job.run(job);
        await service.job.complete();
        return job.row.claimToken;
      };
      const holder = await env.session("PAT refresh");
      const held = await holder.db.transaction(async (tx) => {
        await tx.execute(sql`select id from account_integrations where id=${pat.id} for update`);
        expect(
          await service.remove({
            target,
            actorUserId: userId,
            forceAbandonSlackCanvases: false,
            forceAbandonSlackTokens: false,
          }),
        ).toEqual({ status: "deleting" });
        expect(await read()).toMatchObject({ blockedReason: null, claimToken: null });
        const token = await resume();
        expect(await read()).toMatchObject({ blockedReason: null, claimToken: null });
        expect(reconcile).not.toHaveBeenCalled();
        return token;
      });
      expect(await resume()).not.toBe(held);
      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(await read()).toBeUndefined();
    },
  );

  it.each([
    ["account", false],
    ["project", false],
    ["account", true],
    ["project", true],
  ] as const)(
    "reconciles an unknown receipt before %s readiness and rechecks at cascade (production=%s)",
    async (kind, production) => {
      const db = seeder.db;
      using revoke = vi
        .spyOn(slackTeardown, "revokeSlackAccountInstallationsForDeletion")
        .mockResolvedValue({ abandoned: [], shared: [] });
      void revoke;
      const fixture = await scaffoldTask(db, { withWorker: false });
      const { projectId, accountId, userId } = fixture;
      await db.execute(
        sql`update agents set worktree_path='', runtime_id=null, session_id=null, pid=null, turn_incarnation_id=null where task_id=${fixture.taskId}`,
      );
      const target = kind === "account" ? { kind, accountId } : { kind, projectId, accountId };
      const requestId = kind === "account" ? accountId : projectId;
      const input = {
        target,
        actorUserId: userId,
        forceAbandonSlackCanvases: false,
        forceAbandonSlackTokens: false,
      };
      const slack = await seedSlackIntegration(db, fixture);
      const id = ulid(),
        hash = "b".repeat(64);
      await db.insert(integrationActionReceipts).values({
        id,
        accountId,
        projectId,
        accountIntegrationId: slack.integration.id,
        projectIntegrationId: slack.binding.id,
        authorizingUserId: userId,
        providerOperation: "fixture",
        target: "external",
        targetKind: "external",
        preparedPayloadHash: hash,
        idempotencyKey: id,
        state: "ambiguous",
      });
      await db.insert(integrationActionReceiptSteps).values({
        id,
        projectId,
        receiptId: id,
        sequence: 1,
        logicalRegionKind: "fixture",
        logicalRegionId: id,
        logicalIntentHash: hash,
        logicalStepKey: hash,
        state: "dispatch_unknown",
        providerPayload: {},
        providerPayloadHash: hash,
        dispatchedAt: new Date(1),
        providerDispatchStartedAt: new Date(1),
        providerDispatchLeaseUntil: new Date(2),
      });
      if (production) {
        await db.update(members).set({ role: "owner" }).where(eq(members.userId, userId));
        using recovery = vi.spyOn(canvasCleanup, "cleanupProjectCanvasMirrors");
        expect(
          await createRemoteDeletion(db, repositoryDeletionOwner(db)).remove(input),
        ).toMatchObject({
          status: "deleting",
        });
        expect(recovery).toHaveBeenCalled();
        expect(
          await db.$count(integrationActionReceiptSteps, eq(integrationActionReceiptSteps.id, id)),
        ).toBe(1);
        await db
          .update(integrationActionReceiptSteps)
          .set({ state: "confirmed", confirmedAt: new Date() })
          .where(eq(integrationActionReceiptSteps.id, id));
        await db
          .update(hardDeletionRequests)
          .set({ retryNotBefore: null, dueAt: new Date(1) })
          .where(eq(hardDeletionRequests.id, requestId));
        expect(await createRemoteDeletion(db, repositoryDeletionOwner(db)).remove(input)).toEqual({
          status: "deleted",
        });
        return;
      }
      let blocked = true;
      let proof = false,
        ready = false;
      const service = createRemoteDeletion(db, {
        pending: () => Promise.resolve(false),
        claim: async (tx) =>
          (
            await tx
              .select()
              .from(integrationActionReceiptSteps)
              .where(eq(integrationActionReceiptSteps.id, id))
          )[0]?.state,
        reconcile: () => Promise.resolve(proof),
        async settle(tx, _claim, state, confirmed) {
          if (blocked) return { kind: "blocked" };
          if (!confirmed) return { kind: "pending", notBefore: new Date(1) };
          if (state === "dispatch_unknown")
            await tx
              .update(integrationActionReceiptSteps)
              .set({ state: "confirmed", confirmedAt: new Date() })
              .where(eq(integrationActionReceiptSteps.id, id));
          return { kind: "settled" };
        },
        settled: () => Promise.resolve(ready),
      });
      const read = async () =>
        (
          await db.select().from(hardDeletionRequests).where(eq(hardDeletionRequests.id, requestId))
        )[0];
      await db.update(members).set({ role: "member" }).where(eq(members.userId, userId));
      await expect(service.remove(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(await read()).toBeUndefined();
      await db.update(members).set({ role: "owner" }).where(eq(members.userId, userId));
      await expect(service.remove(input)).rejects.toThrow(
        "Remote deletion requires downstream reconciliation",
      );
      expect(await read()).toMatchObject({
        blockedReason: "failed",
        dueAt: null,
        claimToken: null,
        claimUntil: null,
      });
      expect(await service.job.claim(db, { limit: 1 })).toEqual([]);
      blocked = false;
      expect(await service.remove(input)).toMatchObject({ status: "deleting" });
      expect(await read()).toMatchObject({ claimToken: null, claimUntil: null });
      const [crashed] = await service.job.claim(db, { limit: 1 });
      if (!crashed) throw new Error("Missing scheduled retry");
      expect(await service.remove(input)).toMatchObject({ status: "deleting" });
      expect((await read())?.claimToken).toBe(crashed.row.claimToken);
      await db
        .update(hardDeletionRequests)
        .set({ claimUntil: new Date(1), blockedReason: "failed" })
        .where(eq(hardDeletionRequests.id, requestId));
      expect(await service.remove(input)).toMatchObject({ status: "deleting" });
      const replacement = await read();
      proof = true;
      await service.job.run(crashed);
      await service.job.complete();
      expect(await read()).toEqual(replacement);
      expect(
        (
          await db
            .select()
            .from(integrationActionReceiptSteps)
            .where(eq(integrationActionReceiptSteps.id, id))
        )[0]?.state,
      ).toBe("dispatch_unknown");
      expect(await service.remove(input)).toMatchObject({ status: "deleting" });
      expect(
        (
          await db
            .select()
            .from(integrationActionReceiptSteps)
            .where(eq(integrationActionReceiptSteps.id, id))
        )[0]?.state,
      ).toBe("confirmed");
      ready = true;
      await db.insert(projectHookCleanups).values({
        id,
        accountId,
        projectId,
        provider: "github",
        repoUrl: "https://github.com/acme/legacy",
        hookId: "17",
        claimToken: ulid(),
        claimUntil: sql`clock_timestamp()+interval '1 hour'`,
      });
      expect(await service.remove(input)).toMatchObject({ status: "deleting" });
      expect(
        (await db.select().from(projectHookCleanups).where(eq(projectHookCleanups.id, id)))[0],
      ).toMatchObject({ completedAt: null, remoteId: null });
      await db
        .update(projectHookCleanups)
        .set({ completedAt: new Date(), outcome: "deleted", claimToken: null, claimUntil: null })
        .where(eq(projectHookCleanups.id, id));
      expect(await service.remove(input)).toMatchObject({ status: "deleted" });
      expect(await read()).toBeUndefined();
    },
  );

  it("rolls back an account deletion on a held runtime gate and retries without a driver error", async () => {
    const fixture = await scaffoldTask(seeder.db, { withWorker: false });
    await seeder.db.execute(
      sql`update agents set worktree_path='', runtime_id=null, session_id=null, pid=null, turn_incarnation_id=null where task_id=${fixture.taskId}`,
    );
    const { runtimeId } = await createTestRuntime(seeder.db, { accountId: fixture.accountId });
    await seeder.db
      .update(members)
      .set({ role: "owner" })
      .where(eq(members.id, fixture.membershipId));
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
        createRemoteDeletion(deleter.db, repositoryDeletionOwner(deleter.db)).remove({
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
