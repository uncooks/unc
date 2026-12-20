import { runSlackCoreJobPass, seedSlackTaskChannel } from "../helpers/slack-core";

import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { dueWorkOutcome } from "@/server/scheduler/due-work";
import { runTasklessExpiry } from "@/server/scheduler/taskless-expiry";
import { runCanvasMirrorLanes, runCanvasSyncDrainLane } from "../helpers/canvas-due-work";
/* eslint-disable @typescript-eslint/no-restricted-types -- transaction proxies preserve production callbacks at the test boundary */
import { eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { AppDb } from "@/server/db/client";
import { setTestDb } from "@/server/db/client";
import {
  beginProviderDispatchLease,
  prepareProviderDispatchAccount,
  ProviderDispatchLeaseExpired,
} from "@/server/db/provider-dispatch-lease";
import {
  documentBindings,
  documentBindingWork,
  documentSyncDrains,
  canvasSyncRequests,
  documents,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  slackCanvasBindingState,
  tasks,
} from "@/server/db/schema";
import { prepareTaskDocumentsForRetention } from "@/server/db/wave1-deletion";
import {
  grantDocumentAttachmentAsHuman,
  revokeDocumentAttachmentAsHuman,
} from "@/server/engine/document-attachments";
import {
  attachDirectHumanDocumentRefsInTransaction,
  prepareNormalDirectHumanDocumentRefsInTransaction,
} from "@/server/engine/document-ref-ingress";
import {
  createDocumentAsHuman,
  deleteDocumentAsHuman,
  mcpCreateDocument,
  promoteDocumentAsHuman,
  saveDocumentAsHuman,
} from "@/server/engine/documents";
import { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import { ownedBindingId } from "@/server/integrations/provider-sync-storage";
import {
  lockCanvasTaskInTransaction,
  lockCanvasTasksInTransaction,
} from "@/server/integrations/slack/canvas-lock";
import { canvasSyncDrainJob } from "@/server/integrations/slack/due-work/canvas";
import { requestCanvasSync } from "@/server/integrations/slack/canvas-sync-requests";
import { createIntegrationOutboxDispatchJob } from "@/server/integrations/outbound/processor";
import {
  registerSlackRoutingProvider,
  withSlackRoutingClientFactory,
} from "@/server/integrations/slack/routing-provider";

import { drainSlackProjectBindingsForDeletion } from "@/server/integrations/slack/teardown";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import type { Tx } from "@/server/task-state/tx";
import { projectRouter } from "@/server/trpc/routers/project";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { createFakeSlackClient, dispatchFakeSlackAttempt } from "../helpers/fake-slack";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  readCanvasBindingRow,
  seedActiveCanvasBinding,
  seedPendingCreateOp,
} from "../helpers/provider";
import {
  bindTaskToSlackConversation,
  seedSlackBinding,
  seedSlackIntegration,
  seedSlackProjectAccess,
} from "../helpers/slack";

interface CommitGate {
  db: AppDb;
  bodyDone: Promise<void>;
  commit(): void;
}

function gateBeforeCommit(session: PostgresSession): CommitGate {
  const done = barrier();
  const mayCommit = barrier();
  const db = new Proxy(session.db, {
    get(source, property, receiver): unknown {
      if (property !== "transaction") return Reflect.get(source, property, receiver);
      return <T>(body: (tx: never) => Promise<T>): Promise<T> =>
        session.db.transaction(async (tx) => {
          const result = await body(tx as never);
          // The due-row claim commits before the document owner transaction reaches this gate.
          if (
            result &&
            typeof result === "object" &&
            "runnable" in result &&
            "settlements" in result &&
            "at" in result
          )
            return result;
          if (
            Array.isArray(result) &&
            result.length > 0 &&
            result.every((row: object) => "claimToken" in row && "documentId" in row)
          )
            return result;
          done.release();
          await mayCommit.wait;
          return result;
        });
    },
  }) as AppDb;
  return {
    db,
    bodyDone: done.wait,
    commit: () => {
      mayCommit.release();
    },
  };
}

function expectNoDeadlock(result: PromiseSettledResult<unknown>): void {
  if (result.status === "fulfilled") return;
  const error = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
  expect(pgErrorInfo(error).code).not.toBe("40P01");
}

describePostgres("Canvas sync request arming races", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let taskNumber = 11_000;

  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "canvas_sync_arming", schema: { kind: "app" } });
    seeder = await env.session("arming seeder");
    first = await env.session("arming first");
    second = await env.session("arming second");
    setTestDb(seeder.db);
  }, 180_000);

  afterEach(async () => {
    setTestDb(null);
    await env.destroy();
  });

  async function seedSlackTask() {
    taskNumber += 1;
    const scaffold = await scaffoldTask(seeder.db, {
      withoutCheckout: true,
      taskNumber,
      taskSlug: `canvas-sync-arming-${String(taskNumber)}`,
      withWorker: false,
    });
    const slack = await seedSlackIntegration(seeder.db, scaffold);
    await bindTaskToSlackConversation(seeder.db, scaffold, slack.binding, {
      channel: `CARM${String(taskNumber)}`,
      ts: "1700000000.000001",
    });
    const ref = await seedSlackTaskChannel(seeder.db, scaffold, {
      channel: `CARM${String(taskNumber)}`,
      ts: "1700000000.000001",
    });
    return { scaffold, slack, ref };
  }

  async function seedBoundCanvas() {
    const fixture = await seedSlackTask();
    const session = buildMcpSession(fixture.scaffold, "coordinator", {
      taskDeliveryCode: "not_required",
    });
    const document = await mcpCreateDocument(seeder.db, session, {
      title: "Arming race Canvas",
      kind: "canvas",
      body: "Initial body.",
      rationale: "Seed an armed Canvas.",
    });
    await runCanvasSyncDrainLane(seeder.db);
    return {
      ...fixture,
      session,
      document,
      bindingId: ownedBindingId(document.id, 1),
      actor: { projectId: fixture.scaffold.projectId, userId: fixture.scaffold.userId },
    };
  }

  it("skips locked Canvas create work and dispatch before retiring their ambiguity receipt", async () => {
    const fixture = await seedBoundCanvas();
    const now = new Date();
    const { receipt, step } = await seedPendingCreateOp(seeder.db, {
      accountId: fixture.scaffold.accountId,
      projectId: fixture.scaffold.projectId,
      bindingId: fixture.bindingId,
      generation: 1,
      boundary: "dispatch_unknown",
      accountIntegrationId: fixture.slack.integration.id,
      projectIntegrationId: fixture.slack.binding.id,
      providerScopeId: fixture.slack.providerScopeId,
      integrationEntityId: null,
      createdAt: new Date(now.getTime() - 24 * 3600_000),
    });
    if (!step) throw new Error("create step missing");
    const expire = (at = new Date(now.getTime() + 3600_000)) =>
      runTasklessExpiry(second.db, { tables: ["integration_action_receipts"], now: at });
    await second.query("SET statement_timeout = '5s'");
    async function expectSkipped(whileLocked: (tx: Tx) => Promise<void>) {
      const gate = gateBeforeCommit(first);
      const holding = gate.db.transaction(whileLocked);
      try {
        await Promise.race([gate.bodyDone, holding]);
        expect(await expire()).toMatchObject({ deleted: 0 });
        expect(
          await second.db
            .select({ id: integrationActionReceipts.id })
            .from(integrationActionReceipts)
            .where(eq(integrationActionReceipts.id, receipt.id)),
        ).toEqual([{ id: receipt.id }]);
      } finally {
        gate.commit();
        await holding;
      }
    }
    await expectSkipped(async (tx) => {
      const rows = await tx
        .select({ id: documentBindingWork.id })
        .from(documentBindingWork)
        .where(eq(documentBindingWork.bindingId, fixture.bindingId))
        .for("update");
      expect(rows.length).toBeGreaterThan(0);
    });

    const owner = {
      kind: "action_step",
      id: step.id,
      receiptId: receipt.id,
      dispatchToken: ulid(),
    } as const;
    await seeder.db
      .update(integrationActionReceiptSteps)
      .set({
        dispatchToken: owner.dispatchToken,
        dispatchClaimExpiresAt: sql`clock_timestamp() + interval '5 minutes'`,
      })
      .where(eq(integrationActionReceiptSteps.id, step.id));
    const stampDispatch = async (tx: Tx) => {
      await prepareProviderDispatchAccount(tx, fixture.scaffold.accountId);
      await beginProviderDispatchLease(tx, owner, 10_000);
    };
    await expectSkipped(stampDispatch);
    expect(await expire(now)).toMatchObject({ deleted: 0 });
    expect(await expire()).toMatchObject({ deleted: 1 });
    await expect(first.db.transaction(stampDispatch)).rejects.toBeInstanceOf(
      ProviderDispatchLeaseExpired,
    );
    expect(await readCanvasBindingRow(second.db, fixture.bindingId)).toMatchObject({
      state: { mirrorStatus: "ambiguous_create" },
    });
  });

  it("claims before document locking and lets a producer flush drain demand while the drain waits", async () => {
    const fixture = await seedBoundCanvas();
    const request = {
      projectId: fixture.scaffold.projectId,
      documentId: fixture.document.id,
      access: true,
    };
    await requestCanvasSync(seeder.db, [request]);
    const before = await seeder.db.select().from(canvasSyncRequests);
    const gate = gateBeforeCommit(first);
    const writer = gate.db.transaction(async (tx) => {
      await lockCanvasTaskInTransaction(tx, fixture.scaffold.taskId);
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, fixture.scaffold.taskId))
        .for("update");
      await tx
        .select({ id: documentBindings.id })
        .from(documentBindings)
        .where(eq(documentBindings.id, fixture.bindingId))
        .for("update");
      await tx
        .select({ id: documents.id })
        .from(documents)
        .where(eq(documents.id, fixture.document.id))
        .for("update");
      await requestCanvasSync(tx, [request]);
    });
    await gate.bodyDone;
    const job = canvasSyncDrainJob(second.db);
    const [claim] = await job.claim(seeder.db, { limit: 1 });
    if (!claim) throw new Error("missing committed drain claim");
    const drain = job.run(claim);
    try {
      expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    } finally {
      gate.commit();
    }
    const results = await Promise.allSettled([writer, drain]);
    results.forEach(expectNoDeadlock);
    for (const result of results) if (result.status === "rejected") throw result.reason;
    await job.complete(claim, dueWorkOutcome(null));
    const remaining = await seeder.db.select().from(canvasSyncRequests);
    expect(remaining).toHaveLength(1);
    expect(before.map((row) => row.id)).not.toContain(remaining[0]?.id);
    const [due] = await seeder.db
      .select()
      .from(documentSyncDrains)
      .where(eq(documentSyncDrains.documentId, fixture.document.id));
    expect(due).toMatchObject({ claimToken: null });
    expect(due?.dueAt).toBeInstanceOf(Date);
  });

  async function createPeerTask(
    fixture: Awaited<ReturnType<typeof seedBoundCanvas>>,
    label: string,
  ): Promise<string> {
    const taskId = ulid();
    taskNumber += 1;
    await createTaskWithLifecycle(seeder.db, {
      task: withTaskExecutionPolicy({
        id: taskId,
        projectId: fixture.scaffold.projectId,
        number: taskNumber,
        workflowId: fixture.scaffold.workflowId,
        slug: `${label}-${String(taskNumber)}`,
        title: `${label} task`,
        content: `${label} task`,
        createdBy: fixture.scaffold.userId,
        deliveryCode: "required",
        resultRequirement: "required",
      }),
      commandId: `canvas-sync-${label}:${taskId}`,
      ingress: "browser",
      receipt: { scope: "project", scopeId: fixture.scaffold.projectId },
    });

    await seedSlackTaskChannel(
      seeder.db,
      { ...fixture.scaffold, taskId, taskNumber },
      {
        channel: `C${label.toUpperCase()}${String(taskNumber)}`,
        ts: "1700000000.000001",
      },
    );
    return taskId;
  }

  async function seedGrantedAttachedLibrary() {
    const fixture = await seedBoundCanvas();
    await grantDocumentAttachmentAsHuman(seeder.db, fixture.actor, {
      documentId: fixture.document.id,
      taskId: fixture.scaffold.taskId,
      revisionId: fixture.document.revision.id,
      role: "reference",
      agentAccess: "edit",
    });
    await seeder.query(
      "UPDATE documents SET placement = 'library', task_id = NULL, source_task_id = NULL, source_task_number = NULL, source_task_title = NULL WHERE id = $1",
      [fixture.document.id],
    );
    const canvasId = `FARM${String(taskNumber)}`;
    const channel = `CARM${String(taskNumber)}`;
    await seedActiveCanvasBinding(seeder.db, {
      accountId: fixture.scaffold.accountId,
      projectId: fixture.scaffold.projectId,
      bindingId: fixture.bindingId,
      documentId: fixture.document.id,
      documentRevisionId: fixture.document.revision.id,
      accountIntegrationId: fixture.slack.integration.id,
      projectIntegrationId: fixture.slack.binding.id,
      providerScopeId: fixture.slack.providerScopeId,
      externalId: canvasId,
      refId: fixture.ref.id,
      principal: { kind: "channel", id: channel },
      bindingState: "live",
      conversionPhase: "editable",
    });
    return { ...fixture, canvasId, channel };
  }

  /**
   * A Library Canvas in project X granted to project Y's channel, whose Slack
   * refs the deletion drain has closed. With `survivor`, X's own task (open
   * main ref) is attached too and stays desired through Y's deletion.
   */
  async function seedCrossProjectGrantedLibrary(opts: { survivor?: boolean } = {}) {
    const fixture = await seedBoundCanvas();
    taskNumber += 1;
    const destination = await scaffoldTask(seeder.db, {
      withoutCheckout: true,
      accountId: fixture.scaffold.accountId,
      userId: fixture.scaffold.userId,
      taskNumber,
      taskSlug: `cascade-y-${String(taskNumber)}`,
      withWorker: false,
    });
    await seedSlackProjectAccess(seeder.db, fixture.slack.integration, destination.projectId);
    const destinationBinding = await seedSlackBinding(
      seeder.db,
      destination,
      fixture.slack.integration,
    );
    await bindTaskToSlackConversation(seeder.db, destination, destinationBinding, {
      channel: `CCASCADE${String(taskNumber)}`,
      ts: "1700000000.000002",
    });
    const channel = `CCASCADE${String(taskNumber)}`;
    const ref = await seedSlackTaskChannel(seeder.db, destination, {
      channel,
      ts: "1700000000.000002",
    });
    await seeder.query(
      "UPDATE documents SET placement = 'library', task_id = NULL, source_task_id = NULL, source_task_number = NULL, source_task_title = NULL WHERE id = $1",
      [fixture.document.id],
    );
    await grantDocumentAttachmentAsHuman(seeder.db, fixture.actor, {
      documentId: fixture.document.id,
      taskId: destination.taskId,
      revisionId: fixture.document.revision.id,
      role: "reference",
      agentAccess: "edit",
    });
    const canvasId = `FCASCADE${String(taskNumber)}`;
    await seedActiveCanvasBinding(seeder.db, {
      accountId: fixture.scaffold.accountId,
      projectId: fixture.scaffold.projectId,
      bindingId: fixture.bindingId,
      documentId: fixture.document.id,
      documentRevisionId: fixture.document.revision.id,
      accountIntegrationId: fixture.slack.integration.id,
      projectIntegrationId: fixture.slack.binding.id,
      providerScopeId: fixture.slack.providerScopeId,
      externalId: canvasId,
      refId: ref.id,
      principal: { kind: "channel", id: channel },
      bindingState: "live",
      conversionPhase: "editable",
    });
    if (opts.survivor) {
      await grantDocumentAttachmentAsHuman(seeder.db, fixture.actor, {
        documentId: fixture.document.id,
        taskId: fixture.scaffold.taskId,
        revisionId: fixture.document.revision.id,
        role: "reference",
        agentAccess: "edit",
      });
    }
    await drainSlackProjectBindingsForDeletion(seeder.db, destination.projectId, new Date());
    await runCanvasSyncDrainLane(seeder.db);
    const survivorChannel = `CARM${String(fixture.scaffold.taskNumber)}`;
    return { ...fixture, destination, canvasId, channel, ref, survivorChannel };
  }

  async function sweepWith(
    client: ReturnType<typeof createFakeSlackClient>,
    db: AppDb = seeder.db,
  ): Promise<void> {
    await runCanvasMirrorLanes(db, {
      now: () => new Date(Date.now() + 120_000),
      clientFactory: () => client,
    });
  }

  function deleteProject(
    db: AppDb,
    fixture: Awaited<ReturnType<typeof seedCrossProjectGrantedLibrary>>,
  ) {
    const caller = projectRouter.createCaller({
      db,
      session: {
        session: {
          id: "canvas-cascade-session",
          userId: fixture.scaffold.userId,
          expiresAt: new Date(Date.now() + 86_400_000),
          token: "canvas-cascade-token",
          createdAt: new Date(),
          updatedAt: new Date(),
          activeOrganizationId: fixture.scaffold.accountId,
        },
        user: {
          id: fixture.scaffold.userId,
          name: "testuser",
          email: "canvas-cascade@test.local",
          emailVerified: true,
          image: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
    });
    return caller.deleteForAccount({
      accountId: fixture.scaffold.accountId,
      id: fixture.destination.projectId,
    });
  }

  async function state(documentId: string, bindingId = ownedBindingId(documentId, 1)) {
    const [document] = await env.readCommitted<{
      state: string;
      version: number | null;
      task_id: string | null;
      source_task_id: string | null;
      placement: string;
    }>("SELECT state, version, task_id, source_task_id, placement FROM documents WHERE id = $1", [
      documentId,
    ]);
    const bindings = await env.readCommitted<{
      id: string;
      document_id: string | null;
      project_id: string;
      provider_scope_id: string | null;
      account_integration_id: string | null;
      project_integration_id: string | null;
      state: string;
    }>(
      "SELECT id, document_id, project_id, provider_scope_id, account_integration_id, project_integration_id, state FROM document_bindings WHERE id = $1",
      [bindingId],
    );
    const work = await env.readCommitted<{
      work_kind: string;
      target_version: number | null;
      abandon: boolean;
    }>(
      "SELECT work_kind, target_version, abandon FROM document_binding_work WHERE binding_id = $1",
      [bindingId],
    );
    const requests = await env.readCommitted<{ id: string }>(
      "SELECT id FROM canvas_sync_requests WHERE document_id = $1",
      [documentId],
    );
    const attachments = await env.readCommitted<{ id: string; revoked: boolean }>(
      "SELECT id, revoked_at IS NOT NULL AS revoked FROM task_attachments WHERE document_id = $1 ORDER BY created_at, id",
      [documentId],
    );
    const receipts = await env.readCommitted<{ operation: string; status: string }>(
      `SELECT COALESCE(r.operation, r.access_intent) AS operation, s.state AS status
         FROM integration_action_receipts r
         JOIN integration_action_receipt_steps s ON s.receipt_id = r.id
        WHERE r.document_binding_id = $1
        ORDER BY r.created_at, r.id`,
      [bindingId],
    );
    return { document, bindings, work, requests, attachments, receipts };
  }

  /** The committed access ledger of a binding, by principal then ordinal. */
  function accessLedger(bindingId: string) {
    return env.readCommitted<{
      principal: string;
      intent: string;
      ordinal: number;
      status: string;
    }>(
      `SELECT r.principal_kind || ':' || r.principal_id AS principal,
              r.access_intent AS intent,
              r.access_ordinal AS ordinal,
              s.state AS status
         FROM integration_action_receipts r
         JOIN integration_action_receipt_steps s
           ON s.receipt_id = r.id AND s.project_id = r.project_id AND s.sequence = 1
        WHERE r.document_binding_id = $1 AND r.access_key IS NOT NULL
        ORDER BY principal, ordinal`,
      [bindingId],
    );
  }

  it.each([
    ["revoke", "writer"],
    ["revoke", "drain"],
    ["kind change", "writer"],
    ["kind change", "drain"],
  ] as const)(
    "R9 decides binding creation on a Library document after a %s when the %s commits first",
    async (writer, firstCommit) => {
      const fixture = await seedSlackTask();
      const actor = {
        projectId: fixture.scaffold.projectId,
        userId: fixture.scaffold.userId,
      };
      const document = await createDocumentAsHuman(seeder.db, actor, {
        placement: "library",
        title: "Creation eligibility race",
        kind: writer === "revoke" ? "general" : "canvas",
        body: "Eligibility body.",
        rationale: "Seed a creation eligibility race.",
      });
      await grantDocumentAttachmentAsHuman(seeder.db, actor, {
        documentId: document.id,
        taskId: fixture.scaffold.taskId,
        revisionId: document.revision.id,
        role: "reference",
        agentAccess: "edit",
      });
      // A mention for the revoke race, a Canvas creation request for the kind race.
      await requestCanvasSync(seeder.db, [
        {
          projectId: fixture.scaffold.projectId,
          documentId: document.id,
          hostTaskId: fixture.scaffold.taskId,
          ...(writer === "revoke" ? { reason: "mention" as const } : {}),
          access: false,
        },
      ]);
      const write = (db: AppDb) =>
        writer === "revoke"
          ? revokeDocumentAttachmentAsHuman(db, actor, {
              documentId: document.id,
              taskId: fixture.scaffold.taskId,
            })
          : saveDocumentAsHuman(db, actor, {
              documentId: document.id,
              version: document.version,
              title: document.title,
              kind: "general",
              body: "Eligibility body.",
              rationale: "Stop being a Canvas.",
            });
      const drain = (db: AppDb) => runCanvasSyncDrainLane(db);

      const gate = gateBeforeCommit(first);
      const leading = firstCommit === "writer" ? write(gate.db) : drain(gate.db);
      await gate.bodyDone;
      const trailing = firstCommit === "writer" ? drain(second.db) : write(second.db);
      let blockers: number[] = [];
      try {
        blockers = await env.waitUntilBlocked(second);
      } finally {
        gate.commit();
      }
      expect(blockers).toContain(first.pid);
      const settled = await Promise.allSettled([leading, trailing]);
      settled.forEach(expectNoDeadlock);
      for (const result of settled) {
        if (result.status === "rejected") throw result.reason;
      }

      const actual = await state(document.id);
      if (firstCommit === "writer") {
        expect(actual.bindings).toEqual([]);
        expect(actual.work).toEqual([]);
        expect(actual.requests).toEqual([]);
      } else {
        expect(actual.bindings).toEqual([
          expect.objectContaining({ document_id: document.id, state: "provisioning" }),
        ]);
      }
    },
    180_000,
  );

  it.each(["mention", "revoke"] as const)(
    "R1 keeps mention and attachment revocation atomic when %s commits last",
    async (last) => {
      const fixture = await seedSlackTask();
      const actor = {
        projectId: fixture.scaffold.projectId,
        userId: fixture.scaffold.userId,
      };
      const document = await createDocumentAsHuman(seeder.db, actor, {
        placement: "library",
        title: "Mention revoke race",
        kind: "general",
        body: "Shared from Slack.",
        rationale: "Seed mention and revoke race.",
      });
      await grantDocumentAttachmentAsHuman(seeder.db, actor, {
        documentId: document.id,
        taskId: fixture.scaffold.taskId,
        revisionId: document.revision.id,
        role: "reference",
        agentAccess: "edit",
      });

      const mention = (db: AppDb) =>
        db.transaction(async (tx) => {
          await lockCanvasTaskInTransaction(tx, fixture.scaffold.taskId);
          const input = {
            kind: "direct_human_message" as const,
            normalizedText: document.resultRef,
            selectedDocumentRefs: [document.resultRef],
            urlPolicy: null,
            userId: fixture.scaffold.userId,
            taskId: fixture.scaffold.taskId,
            emitted: new EmittedSystemInputs(),
            documentMention: { provider: "slack" as const, originalDocumentIds: [document.id] },
          };
          const prepared = await prepareNormalDirectHumanDocumentRefsInTransaction(tx, input);
          return attachDirectHumanDocumentRefsInTransaction(tx, { ...input, prepared });
        });
      const revoke = (db: AppDb) =>
        revokeDocumentAttachmentAsHuman(db, actor, {
          documentId: document.id,
          taskId: fixture.scaffold.taskId,
        });
      const firstGate = gateBeforeCommit(first);
      const leading = last === "revoke" ? mention(firstGate.db) : revoke(firstGate.db);
      await firstGate.bodyDone;
      const trailing = last === "revoke" ? revoke(second.db) : mention(second.db);
      expect(await env.waitUntilBlocked(second)).toContain(first.pid);
      firstGate.commit();
      const settled = await Promise.allSettled([leading, trailing]);
      settled.forEach(expectNoDeadlock);
      for (const result of settled) {
        if (result.status === "rejected") throw result.reason;
      }

      await runCanvasSyncDrainLane(seeder.db);
      const actual = await state(document.id);
      expect(actual.requests).toEqual([]);
      expect(actual.receipts).toEqual([]);
      if (last === "revoke") {
        expect(actual.attachments.filter((row) => !row.revoked)).toEqual([]);
        expect(actual.bindings).toEqual([]);
        expect(actual.work).toEqual([]);
      } else {
        expect(actual.attachments.filter((row) => !row.revoked)).toHaveLength(1);
        expect(actual.bindings).toEqual([
          expect.objectContaining({
            document_id: document.id,
            project_id: fixture.scaffold.projectId,
            provider_scope_id: fixture.slack.providerScopeId,
            account_integration_id: fixture.slack.integration.id,
            project_integration_id: fixture.slack.binding.id,
            state: "provisioning",
          }),
        ]);
        expect(actual.work).toEqual([
          { work_kind: "reconcile", target_version: 1, abandon: false },
        ]);
      }
    },
    180_000,
  );

  it.each(["edit", "retention"] as const)(
    "R2 preserves an edited bound document when %s commits last",
    async (last) => {
      const fixture = await seedBoundCanvas();
      const sourceTaskId = fixture.scaffold.taskId;
      const ownerTaskId = ulid();
      taskNumber += 1;
      await createTaskWithLifecycle(seeder.db, {
        task: withTaskExecutionPolicy({
          id: ownerTaskId,
          projectId: fixture.scaffold.projectId,
          number: taskNumber,
          workflowId: fixture.scaffold.workflowId,
          slug: `canvas-owner-${String(taskNumber)}`,
          title: "Canvas owner",
          content: "Owner task",
          createdBy: fixture.scaffold.userId,
          deliveryCode: "required",
          resultRequirement: "required",
        }),
        commandId: `canvas-sync-owner:${ownerTaskId}`,
        ingress: "browser",
        receipt: { scope: "project", scopeId: fixture.scaffold.projectId },
      });

      await seeder.db
        .update(documentBindings)
        .set({ state: "provisioning" })
        .where(eq(documentBindings.id, fixture.bindingId));
      await seeder.query("UPDATE documents SET task_id = $1 WHERE id = $2", [
        ownerTaskId,
        fixture.document.id,
      ]);

      const edit = (db: AppDb) =>
        saveDocumentAsHuman(db, fixture.actor, {
          documentId: fixture.document.id,
          version: fixture.document.version,
          title: fixture.document.title,
          kind: "canvas",
          body: "Edited while source retention runs.",
          rationale: "Exercise edit and retention arming.",
        });
      const retain = (db: AppDb) =>
        db.transaction(async (tx) => {
          await lockCanvasTaskInTransaction(tx, sourceTaskId);
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.id, sourceTaskId))
            .for("update");
          await prepareTaskDocumentsForRetention(tx, {
            projectId: fixture.scaffold.projectId,
            taskId: sourceTaskId,
          });
        });
      if (last === "retention") {
        await edit(first.db);
        await retain(second.db);
      } else {
        await retain(first.db);
        await edit(second.db);
      }
      await runCanvasSyncDrainLane(seeder.db);

      const actual = await state(fixture.document.id, fixture.bindingId);
      expect(actual.document).toMatchObject({
        state: "live",
        version: 2,
        task_id: ownerTaskId,
        source_task_id: null,
      });
      expect(actual.bindings).toEqual([
        expect.objectContaining({ document_id: fixture.document.id, state: "provisioning" }),
      ]);
      expect(actual.work).toEqual([{ work_kind: "reconcile", target_version: 2, abandon: false }]);
      expect(actual.requests).toEqual([]);
      expect(actual.attachments).toEqual([]);
      expect(
        actual.receipts.filter((row) => row.operation === "revoke" || row.operation === "delete"),
      ).toEqual([]);
    },
    180_000,
  );

  it("R3 leaves a request inserted after the drain read for the next drain", async () => {
    const fixture = await seedBoundCanvas();
    await seeder.query("DELETE FROM document_binding_work WHERE binding_id = $1", [
      fixture.bindingId,
    ]);
    await requestCanvasSync(seeder.db, [
      { projectId: fixture.scaffold.projectId, documentId: fixture.document.id, access: false },
    ]);
    const drainGate = gateBeforeCommit(first);
    const firstDrain = runCanvasSyncDrainLane(drainGate.db);
    await drainGate.bodyDone;
    const producer = requestCanvasSync(second.db, [
      { projectId: fixture.scaffold.projectId, documentId: fixture.document.id, access: false },
    ]);
    try {
      expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    } finally {
      drainGate.commit();
    }
    await producer;
    await expect(firstDrain).resolves.toBe(1);
    expect((await state(fixture.document.id, fixture.bindingId)).requests).toHaveLength(1);
    await expect(runCanvasSyncDrainLane(second.db)).resolves.toBe(1);
    const actual = await state(fixture.document.id, fixture.bindingId);
    expect(actual.requests).toEqual([]);
    expect(actual.work).toEqual([{ work_kind: "reconcile", target_version: 1, abandon: false }]);
  }, 180_000);

  it.each(["lease", "promotion"] as const)(
    "R4 preserves promotion arming when %s commits last",
    async (last) => {
      const fixture = await seedBoundCanvas();
      await grantDocumentAttachmentAsHuman(seeder.db, fixture.actor, {
        documentId: fixture.document.id,
        taskId: fixture.scaffold.taskId,
        revisionId: fixture.document.revision.id,
        role: "reference",
        agentAccess: "read",
      });
      const lease = (db: AppDb) =>
        db.transaction(async (tx) => {
          await lockCanvasTaskInTransaction(tx, fixture.scaffold.taskId);
          await tx
            .select({ id: documentBindings.id })
            .from(documentBindings)
            .where(eq(documentBindings.id, fixture.bindingId))
            .for("update");
          await tx
            .select({ id: documentBindingWork.id })
            .from(documentBindingWork)
            .where(eq(documentBindingWork.bindingId, fixture.bindingId))
            .for("update");
        });
      const promote = (db: AppDb) =>
        promoteDocumentAsHuman(db, fixture.actor, {
          documentId: fixture.document.id,
          version: fixture.document.version,
          rationale: "Promote while a mirror lease is held.",
        });
      const firstGate = gateBeforeCommit(first);
      const leading = last === "promotion" ? lease(firstGate.db) : promote(firstGate.db);
      await firstGate.bodyDone;
      const trailing = last === "promotion" ? promote(second.db) : lease(second.db);
      expect(await env.waitUntilBlocked(second)).toContain(first.pid);
      firstGate.commit();
      const settled = await Promise.allSettled([leading, trailing]);
      settled.forEach(expectNoDeadlock);
      expect(settled.every((result) => result.status === "fulfilled")).toBe(true);
      await runCanvasSyncDrainLane(seeder.db);
      const actual = await state(fixture.document.id, fixture.bindingId);
      expect(actual.document).toMatchObject({ placement: "library", task_id: null, version: 2 });
      expect(actual.bindings).toEqual([
        expect.objectContaining({ document_id: fixture.document.id, state: "provisioning" }),
      ]);
      expect(actual.work).toEqual([{ work_kind: "reconcile", target_version: 2, abandon: false }]);
      expect(actual.requests).toEqual([]);
      expect(actual.attachments).toHaveLength(1);
      expect(actual.attachments[0]?.revoked).toBe(false);
      expect(
        actual.receipts.filter((row) => row.operation === "revoke" || row.operation === "delete"),
      ).toEqual([]);
    },
    180_000,
  );

  it("R5a withdraws the grant when the only granting channel closes during teardown", async () => {
    const fixture = await seedGrantedAttachedLibrary();
    await seeder.query(
      "UPDATE task_channels SET status = 'closed', closed_at = clock_timestamp() WHERE id = $1",
      [fixture.ref.id],
    );
    expect((await state(fixture.document.id, fixture.bindingId)).work).toHaveLength(1);
    const client = createFakeSlackClient({ canvasId: fixture.canvasId });
    await sweepWith(client);

    const actual = await state(fixture.document.id, fixture.bindingId);
    expect(actual.document?.state).toBe("live");
    expect(actual.bindings).toEqual([
      expect.objectContaining({ document_id: fixture.document.id, state: "live" }),
    ]);
    expect(actual.attachments).toHaveLength(1);
    expect(actual.attachments[0]?.revoked).toBe(false);
    expect(actual.requests).toEqual([]);
    expect(actual.work).toEqual([]);
    expect(client.calls).toEqual([
      {
        method: "canvases.access.delete",
        args: { canvas_id: fixture.canvasId, channel_ids: [fixture.channel] },
      },
    ]);
    expect(actual.receipts).toEqual([
      { operation: "grant", status: "confirmed" },
      { operation: "revoke", status: "confirmed" },
    ]);
  }, 180_000);

  it.each(["mirror", "cascade"] as const)(
    "R5b fences the final cascade until cleanup settles with %s admitted first",
    async (firstRead) => {
      const fixture = await seedCrossProjectGrantedLibrary({ survivor: true });
      const client = createFakeSlackClient({ canvasId: fixture.canvasId });
      const revokeDispatched = barrier();
      const returnRevoke = barrier();
      if (firstRead === "mirror") {
        const accessDelete = client.canvasesAccessDelete.bind(client);
        client.canvasesAccessDelete = dispatchFakeSlackAttempt(async (opts, attempt) => {
          await accessDelete(opts, attempt);
          revokeDispatched.release();
          await returnRevoke.wait;
        });
      }
      const pendingWork = async () => ({
        requests: await seeder.db
          .select()
          .from(canvasSyncRequests)
          .where(eq(canvasSyncRequests.documentId, fixture.document.id)),
        work: await seeder.db
          .select()
          .from(documentBindingWork)
          .where(eq(documentBindingWork.bindingId, fixture.bindingId))
          .orderBy(documentBindingWork.workKind),
      });
      const suffix = ulid().toLowerCase();
      const dispatchFunction = `canvas_mirror_dispatch_gate_${suffix}`;
      const dispatchTrigger = `canvas_mirror_dispatch_trigger_${suffix}`;
      const dispatchKey = `canvas-mirror-dispatch-${suffix}`;
      const leaseFunction = `canvas_mirror_lease_gate_${suffix}`;
      const leaseTrigger = `canvas_mirror_lease_trigger_${suffix}`;
      const leaseKey = `canvas-mirror-lease-${suffix}`;
      const cascadeFunction = `canvas_project_cascade_gate_${suffix}`;
      const cascadeTrigger = `canvas_project_cascade_trigger_${suffix}`;
      const cascadeKey = `canvas-project-cascade-${suffix}`;
      const mirrorControl = await env.session("mirror transaction trigger control");
      const cascadeControl = await env.session("project cascade trigger control");
      let mirrorControlOpen = false;
      let cascadeControlOpen = false;
      let mirror!: Promise<void>;
      let admittedDeletion!: ReturnType<typeof deleteProject>;
      let cascade!: ReturnType<typeof deleteProject>;
      try {
        await seeder.query(`
          CREATE FUNCTION ${dispatchFunction}() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF OLD.state = 'ready'
               AND NEW.state = 'dispatch_unknown'
               AND EXISTS (
                 SELECT 1 FROM integration_action_receipts r
                  WHERE r.id = NEW.receipt_id
                    AND r.document_binding_id = '${fixture.bindingId}'
                    AND r.access_intent = 'revoke'
               ) THEN
              PERFORM pg_advisory_xact_lock(hashtext('${dispatchKey}'));
            END IF;
            RETURN NEW;
          END $$;
          CREATE TRIGGER ${dispatchTrigger}
            BEFORE UPDATE ON integration_action_receipt_steps
            FOR EACH ROW EXECUTE FUNCTION ${dispatchFunction}();
          CREATE FUNCTION ${leaseFunction}() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF OLD.binding_id = '${fixture.bindingId}'
               AND OLD.lease_token IS NULL
               AND NEW.lease_token IS NOT NULL THEN
              PERFORM pg_advisory_xact_lock(hashtext('${leaseKey}'));
            END IF;
            RETURN NEW;
          END $$;
          CREATE TRIGGER ${leaseTrigger}
            BEFORE UPDATE ON document_binding_work
            FOR EACH ROW EXECUTE FUNCTION ${leaseFunction}();
        `);
        await seeder.query(`
          CREATE FUNCTION ${cascadeFunction}() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF OLD.id = '${fixture.destination.projectId}' THEN
              PERFORM pg_advisory_xact_lock(hashtext('${cascadeKey}'));
            END IF;
            RETURN OLD;
          END $$;
          CREATE TRIGGER ${cascadeTrigger}
            BEFORE DELETE ON projects
            FOR EACH ROW EXECUTE FUNCTION ${cascadeFunction}();
        `);
        await mirrorControl.query("BEGIN");
        mirrorControlOpen = true;
        await mirrorControl.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
          firstRead === "mirror" ? dispatchKey : leaseKey,
        ]);
        await cascadeControl.query("BEGIN");
        cascadeControlOpen = true;
        await cascadeControl.query("SELECT pg_advisory_xact_lock(hashtext($1))", [cascadeKey]);

        // The fake has no outstanding provider call at admission.
        if (firstRead === "mirror") {
          mirror = sweepWith(client, first.db);
          expect(await env.waitUntilBlocked(first)).toEqual([mirrorControl.pid]);
          admittedDeletion = deleteProject(second.db, fixture);
          const deleting = Promise.allSettled([admittedDeletion]);
          expect(await env.waitUntilBlocked(second)).toEqual([first.pid]);
          await mirrorControl.query("COMMIT");
          mirrorControlOpen = false;
          await revokeDispatched.wait;
          // Keep dispatch_unknown committed until deletion has armed both lanes.
          const [attempt] = await deleting;
          expect(attempt).toEqual({ status: "fulfilled", value: { status: "deleting" } });
          expect((await pendingWork()).work.map((row) => row.workKind)).toEqual([
            "cleanup",
            "reconcile",
          ]);
          expect(await accessLedger(fixture.bindingId)).toContainEqual({
            principal: `channel:${fixture.channel}`,
            intent: "revoke",
            ordinal: 1,
            status: "dispatch_unknown",
          });
          returnRevoke.release();
          await mirror;
        } else {
          await expect(deleteProject(second.db, fixture)).resolves.toEqual({
            status: "deleting",
          });
          mirror = sweepWith(client, first.db);
          expect(await env.waitUntilBlocked(first)).toEqual([mirrorControl.pid]);
          expect(
            await env.readCommitted("SELECT id FROM projects WHERE id = $1", [
              fixture.destination.projectId,
            ]),
          ).toHaveLength(1);
          await mirrorControl.query("COMMIT");
          mirrorControlOpen = false;
          await mirror;
        }

        // Live bindings consume cleanup-only demand before their reconcile lane revokes.
        for (
          let pass = 0;
          pass < 3 && client.callsTo("canvases.access.delete").length === 0;
          pass++
        )
          await sweepWith(client, first.db);

        // A completed fake call has returned. Advance only its recorded
        // high-water deadline before retrying the real deletion endpoint.
        await seeder.query(
          `UPDATE integration_action_receipt_steps s
              SET provider_dispatch_lease_until = clock_timestamp() - interval '1 second'
             FROM integration_action_receipts r
            WHERE r.id = s.receipt_id AND r.document_binding_id = $1`,
          [fixture.bindingId],
        );
        await seeder.query(
          "UPDATE document_binding_work SET provider_dispatch_lease_until = clock_timestamp() - interval '1 second' WHERE binding_id = $1",
          [fixture.bindingId],
        );
        await seeder.query(
          "UPDATE document_bindings SET provider_dispatch_lease_until = clock_timestamp() - interval '1 second' WHERE id = $1",
          [fixture.bindingId],
        );
        expect(client.callsTo("canvases.access.delete")).toHaveLength(1);
        cascade = deleteProject(second.db, fixture);
        void Promise.allSettled([cascade]);
        expect(await env.waitUntilBlocked(second, { operation: cascade })).toEqual([
          cascadeControl.pid,
        ]);
        expect(client.callsTo("canvases.access.delete")).toHaveLength(1);
        await cascadeControl.query("COMMIT");
        cascadeControlOpen = false;
        expect(await cascade).toEqual({ status: "deleted" });
      } finally {
        returnRevoke.release();
        if (mirrorControlOpen) await mirrorControl.query("ROLLBACK");
        if (cascadeControlOpen) await cascadeControl.query("ROLLBACK");
        await Promise.allSettled([mirror, admittedDeletion, cascade].filter(Boolean));
        await seeder.query(
          `DROP TRIGGER IF EXISTS ${dispatchTrigger} ON integration_action_receipt_steps`,
        );
        await seeder.query(`DROP FUNCTION IF EXISTS ${dispatchFunction}()`);
        await seeder.query(`DROP TRIGGER IF EXISTS ${leaseTrigger} ON document_binding_work`);
        await seeder.query(`DROP FUNCTION IF EXISTS ${leaseFunction}()`);
        await seeder.query(`DROP TRIGGER IF EXISTS ${cascadeTrigger} ON projects`);
        await seeder.query(`DROP FUNCTION IF EXISTS ${cascadeFunction}()`);
        await mirrorControl.end();
        await cascadeControl.end();
      }
      const settled = await Promise.allSettled([mirror, cascade]);
      settled.forEach(expectNoDeadlock);
      for (const result of settled) {
        if (result.status === "rejected") throw result.reason;
      }
      // Each sweep admits only one work row per document. Live-binding cleanup
      // consumes its own pass without granting the surviving channel.
      await runCanvasSyncDrainLane(seeder.db);
      let pending = await pendingWork();
      if (firstRead === "mirror")
        expect(pending.work.map((row) => row.workKind)).toEqual(["cleanup", "reconcile"]);
      // Cleanup, reconcile, link-notice completion and re-armed demand must settle
      // within four passes. Completion requires empty persisted request and work queues.
      registerSlackRoutingProvider();
      let now = new Date(Date.now() + 3_600_000);
      for (let pass = 0; pass < 4 && (pending.requests.length || pending.work.length); pass++) {
        now = new Date(
          Math.max(now.getTime(), ...pending.work.map((row) => row.nextAttemptAt?.getTime() ?? 0)),
        );
        await runCanvasMirrorLanes(seeder.db, {
          now: () => now,
          clientFactory: () => client,
        });
        // Reconcile clears only after its queued link notice is delivered.
        await withSlackRoutingClientFactory(
          () => client,
          () =>
            runSlackCoreJobPass(seeder.db, createIntegrationOutboxDispatchJob(seeder.db), { now }),
        );
        pending = await pendingWork();
        for (const row of pending.work)
          expect(row, "Canvas work must not enter failure backoff").toMatchObject({
            failureCount: 0,
            lastErrorCode: null,
          });
        if (firstRead === "mirror" && pass === 0) {
          expect(pending.work.map((row) => row.workKind)).toEqual(["reconcile"]);
          expect(client.callsTo("canvases.access.set")).toHaveLength(0);
        }
      }
      expect(pending, "Canvas lanes must reach quiescence").toEqual({ requests: [], work: [] });

      const actual = await state(fixture.document.id, fixture.bindingId);
      expect(actual.document?.state).toBe("live");
      expect(actual.bindings).toEqual([
        expect.objectContaining({ document_id: fixture.document.id, state: "live" }),
      ]);
      expect(actual.attachments.map((row) => row.revoked)).toEqual([false]);
      expect(actual.requests).toEqual([]);
      expect(await accessLedger(fixture.bindingId)).toEqual([
        {
          principal: `channel:${fixture.survivorChannel}`,
          intent: "grant",
          ordinal: 0,
          status: "confirmed",
        },
        {
          principal: `channel:${fixture.channel}`,
          intent: "grant",
          ordinal: 0,
          status: "confirmed",
        },
        {
          principal: `channel:${fixture.channel}`,
          intent: "revoke",
          ordinal: 1,
          status: "confirmed",
        },
      ]);
      expect(client.callsTo("canvases.access.delete").map((call) => call.args)).toEqual([
        { canvas_id: fixture.canvasId, channel_ids: [fixture.channel] },
      ]);
      expect(client.callsTo("canvases.access.set").map((call) => call.args)).toEqual([
        {
          canvas_id: fixture.canvasId,
          access_level: "write",
          channel_ids: [fixture.survivorChannel],
        },
      ]);
    },
    180_000,
  );

  it("R6 coalesces two drains of the same mention into one binding and work row", async () => {
    const fixture = await seedSlackTask();
    const actor = { projectId: fixture.scaffold.projectId, userId: fixture.scaffold.userId };
    const document = await createDocumentAsHuman(seeder.db, actor, {
      placement: "library",
      title: "Concurrent mention drains",
      kind: "general",
      body: "Mention body.",
      rationale: "Seed two concurrent drains.",
    });
    await grantDocumentAttachmentAsHuman(seeder.db, actor, {
      documentId: document.id,
      taskId: fixture.scaffold.taskId,
      revisionId: document.revision.id,
      role: "reference",
      agentAccess: "edit",
    });
    await requestCanvasSync(seeder.db, [
      {
        projectId: fixture.scaffold.projectId,
        documentId: document.id,
        hostTaskId: fixture.scaffold.taskId,
        reason: "mention",
        access: false,
      },
    ]);
    const gate = gateBeforeCommit(first);
    const one = runCanvasSyncDrainLane(gate.db);
    await gate.bodyDone;
    const two = runCanvasSyncDrainLane(second.db);
    await expect(two).resolves.toBe(0);
    await env.assertNotBlocked(second);
    gate.commit();
    const settled = await Promise.allSettled([one, two]);
    settled.forEach(expectNoDeadlock);
    expect(settled.every((result) => result.status === "fulfilled")).toBe(true);
    const actual = await state(document.id);
    expect(actual.bindings).toHaveLength(1);
    expect(actual.work).toEqual([{ work_kind: "reconcile", target_version: 1, abandon: false }]);
    expect(actual.requests).toEqual([]);
    expect(actual.receipts).toEqual([]);
  }, 180_000);

  it.each(["conversion", "retention"] as const)(
    "R7a applies source-task retention according to the %s-first order",
    async (firstCommit) => {
      const fixture = await seedBoundCanvas();
      const sourceTaskId = await createPeerTask(fixture, "source");
      await seeder.query(
        `UPDATE documents
            SET source_task_id = $1, source_task_number = $2, source_task_title = 'Source task'
          WHERE id = $3`,
        [sourceTaskId, taskNumber, fixture.document.id],
      );
      const convert = (db: AppDb) =>
        db.transaction(async (tx) => {
          await lockCanvasTasksInTransaction(tx, [fixture.scaffold.taskId, sourceTaskId]);
          const [binding] = await tx
            .select({ documentId: documentBindings.documentId })
            .from(documentBindings)
            .where(eq(documentBindings.id, fixture.bindingId))
            .for("update");
          if (binding?.documentId !== fixture.document.id) return false;
          await tx
            .update(slackCanvasBindingState)
            .set({ conversionPhase: "grant_pending" })
            .where(eq(slackCanvasBindingState.bindingId, fixture.bindingId));
          return true;
        });
      const retain = (db: AppDb) =>
        db.transaction(async (tx) => {
          await lockCanvasTaskInTransaction(tx, fixture.scaffold.taskId);
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.id, fixture.scaffold.taskId))
            .for("update");
          await prepareTaskDocumentsForRetention(tx, {
            projectId: fixture.scaffold.projectId,
            taskId: fixture.scaffold.taskId,
          });
        });
      const gate = gateBeforeCommit(first);
      const leading = firstCommit === "conversion" ? convert(gate.db) : retain(gate.db);
      await gate.bodyDone;
      const trailing = firstCommit === "conversion" ? retain(second.db) : convert(second.db);
      expect(await env.waitUntilBlocked(second)).toContain(first.pid);
      gate.commit();
      const settled = await Promise.allSettled([leading, trailing]);
      settled.forEach(expectNoDeadlock);
      expect(settled.every((result) => result.status === "fulfilled")).toBe(true);
      await runCanvasSyncDrainLane(seeder.db);
      const actual = await state(fixture.document.id, fixture.bindingId);
      expect(actual.requests).toEqual([]);
      expect(actual.attachments).toEqual([]);
      expect(actual.receipts.filter((row) => row.operation === "delete")).toEqual([]);
      if (firstCommit === "conversion") {
        expect(actual.document).toMatchObject({
          state: "live",
          task_id: null,
          source_task_id: sourceTaskId,
        });
        expect(actual.bindings).toEqual([
          expect.objectContaining({ document_id: fixture.document.id }),
        ]);
      } else {
        expect(actual.document).toBeUndefined();
        expect(actual.bindings).toEqual([expect.objectContaining({ document_id: null })]);
        expect(actual.work).toEqual([{ work_kind: "reconcile", target_version: 1, abandon: true }]);
      }
    },
    180_000,
  );

  it.each(["conversion", "retention"] as const)(
    "R7b keeps an attachment-pinned document when %s commits first",
    async (firstCommit) => {
      const fixture = await seedBoundCanvas();
      const attachedTaskId = await createPeerTask(fixture, "attached");
      await grantDocumentAttachmentAsHuman(seeder.db, fixture.actor, {
        documentId: fixture.document.id,
        taskId: attachedTaskId,
        revisionId: fixture.document.revision.id,
        role: "reference",
        agentAccess: "edit",
      });
      const convert = (db: AppDb) =>
        db.transaction(async (tx) => {
          await lockCanvasTasksInTransaction(tx, [fixture.scaffold.taskId, attachedTaskId]);
          const [binding] = await tx
            .select({ documentId: documentBindings.documentId })
            .from(documentBindings)
            .where(eq(documentBindings.id, fixture.bindingId))
            .for("update");
          if (binding?.documentId !== fixture.document.id) return false;
          await tx
            .update(slackCanvasBindingState)
            .set({ conversionPhase: "grant_pending" })
            .where(eq(slackCanvasBindingState.bindingId, fixture.bindingId));
          return true;
        });
      const retain = (db: AppDb) =>
        db.transaction(async (tx) => {
          await lockCanvasTaskInTransaction(tx, fixture.scaffold.taskId);
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.id, fixture.scaffold.taskId))
            .for("update");
          await prepareTaskDocumentsForRetention(tx, {
            projectId: fixture.scaffold.projectId,
            taskId: fixture.scaffold.taskId,
          });
        });
      const gate = gateBeforeCommit(first);
      const leading = firstCommit === "conversion" ? convert(gate.db) : retain(gate.db);
      await gate.bodyDone;
      const trailing = firstCommit === "conversion" ? retain(second.db) : convert(second.db);
      expect(await env.waitUntilBlocked(second)).toContain(first.pid);
      gate.commit();
      const settled = await Promise.allSettled([leading, trailing]);
      settled.forEach(expectNoDeadlock);
      expect(settled.every((result) => result.status === "fulfilled")).toBe(true);
      await runCanvasSyncDrainLane(seeder.db);
      const actual = await state(fixture.document.id, fixture.bindingId);
      expect(actual.document).toMatchObject({ state: "live", task_id: null });
      expect(actual.bindings).toEqual([
        expect.objectContaining({ document_id: fixture.document.id }),
      ]);
      expect(actual.attachments).toHaveLength(1);
      expect(actual.attachments[0]?.revoked).toBe(false);
      expect(actual.requests).toEqual([]);
      expect(actual.receipts.filter((row) => row.operation === "delete")).toEqual([]);
    },
    180_000,
  );

  it.each(["conversion", "deletion"] as const)(
    "R8 keeps conversion and deletion atomic when %s commits first",
    async (firstCommit) => {
      const fixture = await seedBoundCanvas();
      await seeder.query(
        "UPDATE documents SET placement = 'library', task_id = NULL, source_task_id = NULL, source_task_number = NULL, source_task_title = NULL WHERE id = $1",
        [fixture.document.id],
      );
      const convert = (db: AppDb) =>
        db.transaction(async (tx) => {
          await lockCanvasTaskInTransaction(tx, fixture.scaffold.taskId);
          const [binding] = await tx
            .select({ documentId: documentBindings.documentId })
            .from(documentBindings)
            .where(eq(documentBindings.id, fixture.bindingId))
            .for("update");
          if (binding?.documentId !== fixture.document.id) return false;
          await tx
            .update(slackCanvasBindingState)
            .set({ conversionPhase: "grant_pending" })
            .where(eq(slackCanvasBindingState.bindingId, fixture.bindingId));
          return true;
        });
      const remove = (db: AppDb) =>
        deleteDocumentAsHuman(db, fixture.actor, {
          documentId: fixture.document.id,
          version: fixture.document.version,
          rationale: "Delete while conversion commits.",
        });
      if (firstCommit === "deletion") {
        await expect(remove(first.db)).resolves.toMatchObject({ id: fixture.document.id });
        await expect(convert(second.db)).resolves.toBe(false);
        const actual = await state(fixture.document.id, fixture.bindingId);
        expect(actual.document).toBeUndefined();
        expect(actual.bindings).toEqual([expect.objectContaining({ document_id: null })]);
        expect(actual.work).toEqual([
          { work_kind: "reconcile", target_version: 2, abandon: false },
        ]);
        return;
      }
      const gate = gateBeforeCommit(first);
      const leading = convert(gate.db);
      await gate.bodyDone;
      const trailing = remove(second.db);
      let blockers: number[] = [];
      try {
        blockers = await env.waitUntilBlocked(second);
      } finally {
        gate.commit();
      }
      expect(blockers).toContain(first.pid);
      const settled = await Promise.allSettled([leading, trailing]);
      settled.forEach(expectNoDeadlock);
      expect(settled[0]).toMatchObject({ status: "fulfilled", value: true });
      expect(settled[1].status).toBe("rejected");
      const actual = await state(fixture.document.id, fixture.bindingId);
      expect(actual.document?.state).toBe("live");
      expect(actual.bindings).toEqual([
        expect.objectContaining({ document_id: fixture.document.id, state: "provisioning" }),
      ]);
      expect(actual.receipts.filter((row) => row.operation === "delete")).toEqual([]);
    },
    180_000,
  );

  it.each(["edit", "drain"] as const)(
    "R9 reconciles the edited version when %s commits first during first binding creation",
    async (firstCommit) => {
      const fixture = await seedSlackTask();
      const actor = {
        projectId: fixture.scaffold.projectId,
        userId: fixture.scaffold.userId,
      };
      const document = await createDocumentAsHuman(seeder.db, actor, {
        placement: "task",
        taskId: fixture.scaffold.taskId,
        title: "First binding edit race",
        kind: "canvas",
        body: "Version one.",
        rationale: "Seed first binding edit race.",
      });
      const bindingId = ownedBindingId(document.id, 1);
      const edit = (db: AppDb) =>
        saveDocumentAsHuman(db, actor, {
          documentId: document.id,
          version: document.version,
          title: document.title,
          kind: "canvas",
          body: "Version two, committed during binding creation.",
          rationale: "Edit while the first binding is created.",
        });

      const gate = gateBeforeCommit(first);
      const leading = firstCommit === "edit" ? edit(gate.db) : runCanvasSyncDrainLane(gate.db);
      await gate.bodyDone;
      const trailing = firstCommit === "edit" ? runCanvasSyncDrainLane(second.db) : edit(second.db);
      let blockers: number[] = [];
      try {
        blockers = await env.waitUntilBlocked(second);
      } finally {
        gate.commit();
      }
      expect(blockers).toContain(first.pid);
      const settled = await Promise.allSettled([leading, trailing]);
      settled.forEach(expectNoDeadlock);
      for (const result of settled) {
        if (result.status === "rejected") throw result.reason;
      }
      await runCanvasSyncDrainLane(seeder.db);

      const actual = await state(document.id, bindingId);
      expect(actual.document).toMatchObject({ state: "live", version: 2 });
      expect(actual.bindings).toEqual([
        expect.objectContaining({
          document_id: document.id,
          project_id: fixture.scaffold.projectId,
          provider_scope_id: fixture.slack.providerScopeId,
          account_integration_id: fixture.slack.integration.id,
          project_integration_id: fixture.slack.binding.id,
          state: "provisioning",
        }),
      ]);
      expect(actual.work).toEqual([{ work_kind: "reconcile", target_version: 2, abandon: false }]);
      expect(actual.requests).toEqual([]);
      expect(actual.attachments).toEqual([]);
      expect(actual.receipts).toEqual([]);
    },
    180_000,
  );
});
