import { collectResultItems } from "@/server/engine/results/items";
import { resolveResultPolicy } from "@/server/engine/results/policy";
import { createParticipationPeer, expectTaskParticipation } from "../helpers/task-participation";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { afterEach, describe, expect, it, afterAll, beforeAll, beforeEach } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { GENERAL_DOCUMENT_KIND_NAME, CANVAS_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { formatDocumentRef, formatTaskRef, parseUncRef } from "@/lib/unc-ref";
import { normalizeProviderDocumentTitle } from "@/lib/provider-document-title";
import {
  agents,
  documentBindings,
  documentChangelog,
  documentObservations,
  documentRevisions,
  documents,
  events,
  integrationEntities,
  taskAttachments,
  tasks,
  documentKinds,
  slackCanvasBindingState,
  documentProposals,
} from "@/server/db/schema";
import {
  confirmProviderDocumentObservation,
  createDocumentAsHuman,
  deleteDocumentAsHuman,
  getExactDocumentRevision,
  listDocumentRevisions,
  mcpListDocuments,
  promoteDocumentAsHuman,
  mcpCreateDocument,
  mcpUpdateDocument,
  saveDocumentAsHuman,
  resolveMcpDocumentRead,
  DEFAULT_MEMBER_DELETE_RATIONALE,
  sweepReleasedDocuments,
} from "@/server/engine/documents";
import {
  grantDocumentAttachmentAsHuman,
  revokeDocumentAttachmentAsHuman,
  listAttachableDocuments,
} from "@/server/engine/document-attachments";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedSlackIntegration, seedSlackTaskChannel } from "../helpers/slack";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { runCanvasSyncDrainLane } from "../helpers/canvas-due-work";
import { type ResolvedMcpSession } from "@/server/mcp/session";
import { readCanvasMirror } from "@/server/integrations/slack/canvas-binding-state";
import { resolveEffectiveDocumentAttachment } from "@/server/engine/document-effective-attachments";
import {
  deleteUnstartedBinding,
  ownedBindingId,
} from "@/server/integrations/provider-sync-storage";
import {
  readCanvasBindingRow,
  readCanvasWorkRow,
  seedActiveCanvasBinding,
} from "../helpers/provider";
import { GET } from "@/app/api/task-ref-source/route";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
  updateDocumentProposal,
} from "@/server/engine/document-proposals";
import { resolveDocumentDiff } from "@/server/engine/document-diffs";
import { signDocumentTaskRefSourceToken } from "../helpers/task-ref-source-fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

describe("documents-durable", () => {
  describe("durable document placement and revisions", () => {
    let cleanup: (() => Promise<void>) | undefined;

    afterEach(async () => cleanup?.());

    it("keeps reserved identities out of MCP reads, mutations, lists, and attachments", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const s = await scaffoldTask(db, { taskNumber: 1899, taskSlug: "reserved-document" });
      await db.insert(documents).values({
        id: "reserved-document",
        projectId: s.projectId,
        placement: "library",
        state: "reserved",
        seq: 99,
      });
      const human = { projectId: s.projectId, userId: s.userId };
      const session = buildMcpSession(s, "coordinator", { taskDeliveryCode: "not_required" });

      expect((await mcpListDocuments(db, session, {})).documents).toEqual([]);
      const reservedRef = formatDocumentRef(s.projectSlug, 99);
      await expect(resolveMcpDocumentRead(db, session, reservedRef)).rejects.toThrow(/not found/i);
      await expect(
        mcpUpdateDocument(db, session, {
          document_id: reservedRef,
          version: 1,
          body: "still hidden",
          rationale: "A reservation is not editable.",
        }),
      ).rejects.toThrow(/not found/i);
      await expect(
        grantDocumentAttachmentAsHuman(db, human, {
          documentId: "reserved-document",
          taskId: s.taskId,
          revisionId: "missing-reserved-revision",
          role: "reference",
          agentAccess: "read",
        }),
      ).rejects.toThrow(/not found/i);
      expect(
        await db
          .select()
          .from(taskAttachments)
          .where(eq(taskAttachments.documentId, "reserved-document")),
      ).toEqual([]);
    });

    it("audits promotion and grants edit authority only through an exact attachment", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const source = await scaffoldTask(db, { taskNumber: 1901, taskSlug: "durable-source" });
      const attachedTaskId = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: attachedTaskId,
          projectId: source.projectId,
          workflowId: source.workflowId,
          number: 1902,
          slug: "durable-attached",
          title: "Attached task",
          content: "Consume the library document.",
          requirePlanApproval: false,
          createdBy: source.userId,
        }),
        commandId: "test:durable-attached:create",
        ingress: "browser",
        receipt: { scope: "project", scopeId: source.projectId },
      });
      const [attachedTask] = await db.select().from(tasks).where(eq(tasks.id, attachedTaskId));
      if (!attachedTask) throw new Error("attached task fixture missing");
      const [agent] = await db
        .insert(agents)
        .values({
          taskId: attachedTask.id,
          roleId: source.coordinatorRoleId,
          state: "working",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/durable-attached",
          branchName: "durable-attached",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();
      if (!agent) throw new Error("attached agent fixture missing");
      const human = { projectId: source.projectId, userId: source.userId };
      const created = await createDocumentAsHuman(db, human, {
        placement: "task",
        taskId: source.taskId,
        title: "Durable spec",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "## Scope\n\nInitial.",
        rationale: "Create the durable spec.",
      });
      const promoted = await promoteDocumentAsHuman(db, human, {
        documentId: created.id,
        version: created.version,
        rationale: "Promote the approved spec.",
      });

      expect(promoted).toMatchObject({
        placement: "library",
        taskWire: formatTaskRef(source.projectSlug, source.taskNumber),
        sourceTask: {
          id: source.taskId,
          wire: formatTaskRef(source.projectSlug, source.taskNumber),
        },
      });
      const [audit] = await db
        .select()
        .from(documentChangelog)
        .where(
          and(
            eq(documentChangelog.documentId, created.id),
            eq(documentChangelog.documentVersion, promoted.version),
          ),
        );
      expect(audit).toMatchObject({
        action: "promote",
        diff: { placement: { old: "task", new: "library" } },
      });

      await grantDocumentAttachmentAsHuman(db, human, {
        documentId: created.id,
        taskId: attachedTask.id,
        revisionId: promoted.revision.id,
        role: "dependency",
        agentAccess: "edit",
      });
      if (!promoted.resultRef) throw new Error("promoted document fixture is incomplete");
      const session = buildMcpSession(
        {
          ...source,
          taskId: attachedTask.id,
          taskNumber: attachedTask.number,
          coordinator: { id: agent.id, wireName: agent.wireName },
        },
        "coordinator",
        { taskDeliveryCode: "not_required" },
      );
      const relatedTaskIds = [source.taskId, attachedTask.id];
      const readDeadlines = async () => {
        return Promise.all(
          relatedTaskIds.map(async (taskId) => {
            const [taskRow] = await db
              .select({
                cardChangeSeq: tasks.cardChangeSeq,
                reviewNotifyDueAt: tasks.reviewNotifyDueAt,
                conditionCheckDueAt: tasks.conditionCheckDueAt,
              })
              .from(tasks)
              .where(eq(tasks.id, taskId));
            if (!taskRow) throw new Error("related task fixture missing");
            const { cardChangeSeq, ...taskDeadlines } = taskRow;
            const agentDeadlines = await db
              .select({ id: agents.id, strandedRepairAt: agents.strandedRepairAt })
              .from(agents)
              .where(eq(agents.taskId, taskId))
              .orderBy(asc(agents.id));
            return { cardChangeSeq, deadlines: { taskDeadlines, agentDeadlines } };
          }),
        );
      };
      for (const taskId of relatedTaskIds) {
        await db
          .update(tasks)
          .set({ reviewNotifyDueAt: null, conditionCheckDueAt: null })
          .where(eq(tasks.id, taskId));
        await db.update(agents).set({ strandedRepairAt: null }).where(eq(agents.taskId, taskId));
      }
      const beforeEdit = await readDeadlines();
      const patched = await mcpUpdateDocument(db, session, {
        document_id: promoted.wire,
        version: promoted.version,
        body: "## Scope\n\nEdited through an attachment.",
        rationale: "Apply the attached task edit.",
      });
      expect(patched.body).toBe("## Scope\n\nEdited through an attachment.");
      expect(patched.revision.version).toBe(patched.version);
      expect(patched.revision.id).not.toBe(promoted.revision.id);
      expect(patched.retention).toMatchObject({ pinned: true, reasons: ["attachment"] });
      expect(
        (await db.select().from(documents).where(eq(documents.id, created.id)))[0]?.retentionState,
      ).toBe("ordinary");

      const afterEdit = await readDeadlines();
      for (const [index, before] of beforeEdit.entries()) {
        expect(afterEdit[index]?.cardChangeSeq).toBeGreaterThan(before.cardChangeSeq ?? 0);
        expect(afterEdit[index]?.deadlines).toEqual(before.deadlines);
      }

      const attachedList = await mcpListDocuments(db, session, {});
      expect(
        attachedList.documents.find((document) => document.id === promoted.wire),
      ).toMatchObject({
        backing: { kind: "native" },
        source_task: {
          id: source.taskId,
          wire: formatTaskRef(source.projectSlug, source.taskNumber),
        },
        attachment: {
          role: "dependency",
          consumedRevisionId: patched.revision.id,
          agentAccess: "edit",
        },
        access: { read: true, edit: true, reason: "attachment" },
        retention: { pinned: true, reasons: ["attachment"] },
      });
      const history = await listDocumentRevisions(
        db,
        source.projectId,
        created.id,
        attachedTask.id,
      );
      expect(history[0]).toMatchObject({
        backing: { kind: "native" },
        attachment: {
          role: "dependency",
          consumedRevisionId: patched.revision.id,
          agentAccess: "edit",
        },
        access: { read: true, edit: true, reason: "attachment" },
        retention: { pinned: true, reasons: ["attachment"] },
      });

      await expect(
        collectResultItems(db, {
          projectId: source.projectId,
          taskId: attachedTask.id,
          attemptId: ulid(),
          policy: await resolveResultPolicy(db, attachedTask.id),
          include: [promoted.resultRef],
          exclude: [],
          previousAttempt: null,
          repository: null,
          expectedCycle: 1,
        }),
      ).rejects.toThrow(/stale Result document revision/i);
      await expect(
        collectResultItems(db, {
          projectId: source.projectId,
          taskId: attachedTask.id,
          attemptId: ulid(),
          policy: await resolveResultPolicy(db, attachedTask.id),
          include: [patched.resultRef],
          exclude: [],
          previousAttempt: null,
          repository: null,
          expectedCycle: 1,
        }),
      ).resolves.toContainEqual(
        expect.objectContaining({ documentRevisionId: patched.revision.id }),
      );
      await grantDocumentAttachmentAsHuman(db, human, {
        documentId: created.id,
        taskId: attachedTask.id,
        revisionId: patched.revision.id,
        role: "reference",
        agentAccess: "read",
      });
      expect(
        (
          await db
            .select()
            .from(taskAttachments)
            .where(
              and(
                eq(taskAttachments.documentId, created.id),
                eq(taskAttachments.taskId, attachedTask.id),
              ),
            )
        )[0],
      ).toMatchObject({
        role: "dependency",
        agentAccess: "edit",
        consumedRevisionId: patched.revision.id,
      });
      await revokeDocumentAttachmentAsHuman(db, human, {
        documentId: created.id,
        taskId: attachedTask.id,
      });
      const revisionsBeforeRevokedWrite = await db
        .select()
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, created.id));
      const changelogBeforeRevokedWrite = await db
        .select()
        .from(documentChangelog)
        .where(eq(documentChangelog.documentIdSnapshot, created.id));
      await expect(
        mcpUpdateDocument(db, session, {
          document_id: promoted.wire,
          version: patched.version,
          body: "Blocked edit.",
          rationale: "Check revoked edit access.",
        }),
      ).rejects.toThrow(/read-only/i);
      expect(
        await db
          .select()
          .from(documentRevisions)
          .where(eq(documentRevisions.documentId, created.id)),
      ).toHaveLength(revisionsBeforeRevokedWrite.length);
      expect(
        await db
          .select()
          .from(documentChangelog)
          .where(eq(documentChangelog.documentIdSnapshot, created.id)),
      ).toHaveLength(changelogBeforeRevokedWrite.length);
      const [revokedAttachment] = await db
        .select()
        .from(taskAttachments)
        .where(
          and(
            eq(taskAttachments.documentId, created.id),
            eq(taskAttachments.taskId, attachedTask.id),
          ),
        );
      expect(revokedAttachment).toMatchObject({
        consumedRevisionId: patched.revision.id,
        revokedByUserId: source.userId,
        revokedByAgentId: null,
      });
      expect(revokedAttachment?.revokedAt).toBeInstanceOf(Date);
      const attachmentEvents = await db
        .select({ payload: events.payload })
        .from(events)
        .where(
          and(
            eq(events.taskId, attachedTask.id),
            eq(events.eventType, "TaskDocumentAttachmentChanged"),
          ),
        )
        .orderBy(asc(events.id));
      expect(attachmentEvents.map((event) => event.payload)).toMatchObject([
        {
          type: "TaskDocumentAttachmentChanged",
          operation: "grant",
          previousRevisionRef: null,
          nextRevisionRef: promoted.resultRef,
        },
        {
          type: "TaskDocumentAttachmentChanged",
          operation: "advance",
          previousRevisionRef: promoted.resultRef,
          nextRevisionRef: patched.resultRef,
        },
        {
          type: "TaskDocumentAttachmentChanged",
          operation: "revoke",
          previousRevisionRef: patched.resultRef,
          nextRevisionRef: null,
        },
      ]);
      expect(
        (await db.select().from(documents).where(eq(documents.id, created.id)))[0]?.retentionState,
      ).toBe("ordinary");
      await expect(
        collectResultItems(db, {
          projectId: source.projectId,
          taskId: attachedTask.id,
          attemptId: ulid(),
          policy: await resolveResultPolicy(db, attachedTask.id),
          include: [patched.resultRef],
          exclude: [],
          previousAttempt: null,
          repository: null,
          expectedCycle: 1,
        }),
      ).rejects.toThrow(/unrelated to this task/i);
      await db
        .update(documents)
        .set({ retentionState: "pinned" })
        .where(eq(documents.id, created.id));
      await expect(
        deleteDocumentAsHuman(db, human, {
          documentId: created.id,
          version: patched.version,
          rationale: "Check the explicit retention pin.",
        }),
      ).rejects.toThrow(/explicit retention policy/i);
    });

    it("revokes source edit authority at closure while preserving provenance and attachment override", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const source = await scaffoldTask(db, {
        taskNumber: 1921,
        taskSlug: "closed-document-source",
        taskStatus: "created",
      });
      const human = { projectId: source.projectId, userId: source.userId };
      const created = await createDocumentAsHuman(db, human, {
        placement: "task",
        taskId: source.taskId,
        title: "Closure authority spec",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "## Decision\n\nKeep the history.",
        rationale: "Create a document before its source task closes.",
      });
      const sourceSession = buildMcpSession(source, "coordinator", {
        taskDeliveryCode: "not_required",
      });
      await installLegacyTaskStatusPreset(db, source.taskId, "completed");

      const closedRead = await resolveMcpDocumentRead(db, sourceSession, created.wire);
      expect(closedRead).toMatchObject({
        revisionId: created.revision.id,
        source: { task_ref: formatTaskRef(source.projectSlug, source.taskNumber) },
      });
      const history = await listDocumentRevisions(db, source.projectId, created.id, source.taskId);
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({
        id: created.revision.id,
        sourceTask: {
          id: source.taskId,
          wire: formatTaskRef(source.projectSlug, source.taskNumber),
          title: "d",
        },
        access: { read: true, edit: false, reason: "read_only" },
      });
      const revisionsBefore = await db
        .select()
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, created.id));
      const auditBefore = await db
        .select()
        .from(documentChangelog)
        .where(eq(documentChangelog.documentId, created.id));
      expect(closedRead.body).toBe("## Decision\n\nKeep the history.");
      await expect(
        mcpUpdateDocument(db, sourceSession, {
          document_id: created.wire,
          version: created.version,
          body: "A closed source cannot write.",
          rationale: "Verify closure revokes implicit source authority.",
        }),
      ).rejects.toThrow(/read-only/i);
      expect(
        await db
          .select()
          .from(documentRevisions)
          .where(eq(documentRevisions.documentId, created.id)),
      ).toHaveLength(revisionsBefore.length);
      expect(
        await db
          .select()
          .from(documentChangelog)
          .where(eq(documentChangelog.documentId, created.id)),
      ).toHaveLength(auditBefore.length);

      const attachedTaskId = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: attachedTaskId,
          projectId: source.projectId,
          workflowId: source.workflowId,
          number: 1922,
          slug: "closed-document-consumer",
          title: "Document consumer",
          content: "Edit through an explicit attachment.",
          requirePlanApproval: false,
          createdBy: source.userId,

          deliveryCode: "required",
          resultRequirement: "required",
        }),
        commandId: "test:closed-document-consumer:create",
        ingress: "browser",

        receipt: { scope: "project", scopeId: source.projectId },
      });
      const [attachedAgent] = await db
        .insert(agents)
        .values({
          taskId: attachedTaskId,
          roleId: source.coordinatorRoleId,
          state: "working",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/closed-document-consumer",
          branchName: "closed-document-consumer",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();
      if (!attachedAgent) throw new Error("attached task agent missing");
      await grantDocumentAttachmentAsHuman(db, human, {
        documentId: created.id,
        taskId: attachedTaskId,
        revisionId: created.revision.id,
        role: "dependency",
        agentAccess: "edit",
      });
      const attachedSession = buildMcpSession(
        {
          ...source,
          taskId: attachedTaskId,
          taskNumber: 1922,
          coordinator: { id: attachedAgent.id, wireName: attachedAgent.wireName },
        },
        "coordinator",
        { taskDeliveryCode: "not_required" },
      );
      const attachedRead = await resolveMcpDocumentRead(db, attachedSession, created.wire);
      expect(attachedRead).toMatchObject({
        revisionId: created.revision.id,
        source: { task_ref: formatTaskRef(source.projectSlug, source.taskNumber) },
      });
      const patched = await mcpUpdateDocument(db, attachedSession, {
        document_id: created.wire,
        version: created.version,
        body: "## Decision\n\nAn explicit attachment can still write.",
        rationale: "Verify the attachment override.",
      });
      expect(patched).toMatchObject({
        version: created.version + 1,
        body: "## Decision\n\nAn explicit attachment can still write.",
        access: { read: true, edit: true, reason: "attachment" },
        sourceTask: {
          id: source.taskId,
          wire: formatTaskRef(source.projectSlug, source.taskNumber),
          title: "d",
        },
      });
    });

    it("rolls back provider content when observation insertion or pointer advance fails", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const source = await scaffoldTask(db, { taskNumber: 1911, taskSlug: "provider-atomic" });
      const human = { projectId: source.projectId, userId: source.userId };
      const created = await createDocumentAsHuman(db, human, {
        placement: "task",
        taskId: source.taskId,
        title: "Provider spec",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "## State\n\nOne.",
        rationale: "Create provider content.",
      });
      const {
        integration,
        binding: projectIntegration,
        providerScopeId,
      } = await seedSlackIntegration(db, source);
      await db.insert(integrationEntities).values({
        id: "durable-provider-entity",
        accountId: source.accountId,
        providerScopeId,
        accountIntegrationId: integration.id,
        entityKind: "document",
        externalId: "F-durable",
      });
      const [binding] = await db
        .insert(documentBindings)
        .values({
          id: "durable-provider-binding",
          accountId: source.accountId,
          projectId: source.projectId,
          documentId: created.id,
          accountIntegrationId: integration.id,
          providerScopeId,
          integrationEntityId: "durable-provider-entity",
          projectIntegrationId: projectIntegration.id,
          origin: "imported",
          creationProvenance: "test",
          createdByUserId: source.userId,
        })
        .returning();
      if (!binding) throw new Error("provider binding fixture missing");

      const assertUnchanged = async () => {
        const [doc] = await db.select().from(documents).where(eq(documents.id, created.id));
        const revisions = await db
          .select()
          .from(documentRevisions)
          .where(eq(documentRevisions.documentId, created.id));
        const observations = await db
          .select()
          .from(documentObservations)
          .where(eq(documentObservations.documentId, created.id));
        const [liveBinding] = await db
          .select()
          .from(documentBindings)
          .where(eq(documentBindings.id, binding.id));
        expect(doc).toMatchObject({ version: 1, currentRevisionId: created.revision.id });
        expect(revisions).toHaveLength(1);
        expect(observations).toHaveLength(0);
        expect(liveBinding).toMatchObject({ bindingRevision: 0, currentObservationId: null });
      };
      const observationInput = {
        projectId: source.projectId,
        documentId: created.id,
        bindingId: binding.id,
        expectedDocumentVersion: 1,
        expectedLifecycleRevision: 0,
        expectedBindingRevision: 0,
        title: "Provider spec\ntwo\u2028\u202e\0\ud800<script>tool</script>" + "界".repeat(250),
        markdown: "## State\n\nTwo.",
        rationale: "Confirm provider content.",
        cause: "test",
        providerActorExternalId: "provider-editor",
        observedAt: new Date("2026-08-30T08:00:00.000Z"),
      };

      for (const [table, operation, reason] of [
        ["document_observations", "INSERT", "observation insert refused"],
        ["document_bindings", "UPDATE OF current_observation_id", "pointer advance refused"],
      ] as const) {
        await pglite.exec(`
          CREATE FUNCTION fail_provider_confirmation() RETURNS trigger AS $$
          BEGIN
            RAISE EXCEPTION '${reason}';
          END;
          $$ LANGUAGE plpgsql;
          CREATE TRIGGER fail_provider_confirmation BEFORE ${operation} ON ${table}
          FOR EACH ROW EXECUTE FUNCTION fail_provider_confirmation();
        `);
        try {
          await expect(
            confirmProviderDocumentObservation(db, observationInput),
          ).rejects.toMatchObject({
            cause: { message: reason },
          });
          await assertUnchanged();
        } finally {
          await pglite.exec(`
            DROP TRIGGER fail_provider_confirmation ON ${table};
            DROP FUNCTION fail_provider_confirmation();
          `);
        }
      }

      const confirmed = await confirmProviderDocumentObservation(db, observationInput);
      expect(confirmed.document).toMatchObject({
        title: normalizeProviderDocumentTitle(observationInput.title),
        version: 2,
        backing: {
          kind: "provider",
          observationId: confirmed.observationId,
          verifiedCurrentAt: observationInput.observedAt,
        },
      });
      const [observation] = await db
        .select()
        .from(documentObservations)
        .where(eq(documentObservations.id, confirmed.observationId));
      expect(observation).toMatchObject({
        mappedUserId: null,
        providerActorExternalId: observationInput.providerActorExternalId,
        documentRevisionId: confirmed.document.revision.id,
      });
      const [revision] = await db
        .select()
        .from(documentRevisions)
        .where(eq(documentRevisions.id, confirmed.document.revision.id));
      expect(revision).toMatchObject({
        sourceKind: "provider",
        actorUserId: null,
        canonicalMarkdown: observationInput.markdown,
      });
      if (!confirmed.document.resultRef) throw new Error("confirmed Result ref missing");
      await expect(
        collectResultItems(db, {
          projectId: source.projectId,
          taskId: source.taskId,
          attemptId: ulid(),
          policy: await resolveResultPolicy(db, source.taskId),
          include: [confirmed.document.resultRef],
          exclude: [],
          previousAttempt: null,
          repository: null,
          expectedCycle: 1,
        }),
      ).resolves.toContainEqual(
        expect.objectContaining({ documentRevisionId: confirmed.document.revision.id }),
      );
      const exact = await getExactDocumentRevision(db, {
        projectId: source.projectId,
        documentWire: created.wire,
        revisionId: confirmed.document.revision.id,
        actingTaskId: source.taskId,
      });
      expect(exact).toMatchObject({
        title: normalizeProviderDocumentTitle(observationInput.title),
        backing: {
          kind: "provider",
          bindingId: binding.id,
          observationId: confirmed.observationId,
          availability: "available",
          verifiedCurrentAt: observationInput.observedAt,
        },
        attachment: null,
        access: { read: true, edit: false, reason: "read_only" },
        retention: { pinned: true, reasons: ["provider"] },
      });
    });
  });
});

describe("documents-human-audit", () => {
  describe("actor-neutral document mutations and audit", () => {
    let db: TestDb;
    let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
    let s: ScaffoldResult;
    let session: ResolvedMcpSession;

    beforeAll(async () => {
      ({ db, pglite } = await createTestDatabase());
      s = await scaffoldTask(db, { taskNumber: 913, taskSlug: "document-human-audit" });
      session = buildMcpSession(s, "coordinator", { taskDeliveryCode: "not_required" });
      // Kind transitions are what this file audits, so the project needs a
      // vocabulary to move between — the scaffold seeds only the reserved kind.
      await db.insert(documentKinds).values([
        {
          id: ulid(),
          projectId: s.projectId,
          name: "tech-spec",
          description: "Technical specifications.",
        },
        {
          id: ulid(),
          projectId: s.projectId,
          name: "product-spec",
          description: "Product specifications.",
        },
      ]);
    });

    afterAll(async () => destroyTestDatabase(pglite));

    beforeEach(() => {
      process.env.VITEST = "true";
    });

    it("retains a cited observation through Library release without granting document access", async () => {
      const human = { projectId: s.projectId, userId: s.userId };
      const doc = await createDocumentAsHuman(db, human, {
        placement: "library",
        title: "Observation release fixture",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "Observed content",
        rationale: "Seed a Library document.",
      });
      const {
        integration,
        binding: projectIntegration,
        providerScopeId,
      } = await seedSlackIntegration(db, s);
      const bindingId = ulid();
      await db.insert(documentBindings).values({
        id: bindingId,
        accountId: s.accountId,
        projectId: s.projectId,
        documentId: doc.id,
        accountIntegrationId: integration.id,
        projectIntegrationId: projectIntegration.id,
        providerScopeId,
        state: "provisioning",
        origin: "owned",
        creationProvenance: "test",
      });
      const observationId = ulid();
      await db.insert(documentObservations).values({
        id: observationId,
        projectId: s.projectId,
        documentId: doc.id,
        documentRevisionId: doc.revision.id,
        bindingId,
        number: 1,
        cause: "test",
        availability: "available",
        observedAt: new Date(),
      });
      const citationId = ulid();
      await db.insert(taskAttachments).values({
        id: citationId,
        kind: "observation",
        accountId: s.accountId,
        taskId: s.taskId,
        taskProjectId: s.projectId,
        sourceProjectId: s.projectId,
        observationId,
        observationDocumentId: doc.id,
        independent: true,
      });
      const deleteBinding = () =>
        db.transaction((tx) => deleteUnstartedBinding(tx, { projectId: s.projectId, bindingId }));
      await expect(deleteBinding()).resolves.toBe(false);
      await expect(
        resolveEffectiveDocumentAttachment(db, { taskId: s.taskId, documentId: doc.id }),
      ).resolves.toBeNull();
      await expect(
        deleteDocumentAsHuman(db, human, {
          documentId: doc.id,
          version: doc.version,
          rationale: "Hide the pinned document from discovery.",
        }),
      ).resolves.toMatchObject({ released: true });

      await sweepReleasedDocuments(db);
      expect(
        await db
          .select({ id: documentObservations.id })
          .from(documentObservations)
          .where(eq(documentObservations.id, observationId)),
      ).toEqual([{ id: observationId }]);
      await db.delete(taskAttachments).where(eq(taskAttachments.id, citationId));
      await expect(deleteBinding()).resolves.toBe(true);
      await sweepReleasedDocuments(db);
      expect(await db.select().from(documents).where(eq(documents.id, doc.id))).toEqual([]);
    });

    it("releases a member-deleted Library document while references keep it, and defaults a blank rationale", async () => {
      const human = { projectId: s.projectId, userId: s.userId };
      const createLibrary = (title: string) =>
        createDocumentAsHuman(db, human, {
          placement: "library",
          title,
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: `## ${title}\n\nBody.`,
          rationale: "Seed a Library document.",
        });

      const unpinned = await createLibrary("Unpinned release fixture");
      await expect(
        deleteDocumentAsHuman(db, human, {
          documentId: unpinned.id,
          version: unpinned.version,
          rationale: "  ",
        }),
      ).resolves.toMatchObject({ released: false, version: unpinned.version + 1 });
      expect(
        await db
          .select({ action: documentChangelog.action, rationale: documentChangelog.rationale })
          .from(documentChangelog)
          .where(
            and(
              eq(documentChangelog.documentIdSnapshot, unpinned.id),
              eq(documentChangelog.action, "delete"),
            ),
          ),
      ).toEqual([{ action: "delete", rationale: DEFAULT_MEMBER_DELETE_RATIONALE }]);

      const otherTaskId = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: otherTaskId,
          projectId: s.projectId,
          workflowId: s.workflowId,
          number: 914,
          slug: "document-release-other",
          title: "Other task",
          content: "Never attached.",
          requirePlanApproval: false,
          createdBy: s.userId,
        }),
        commandId: "test:document-release-other:create",
        ingress: "browser",
        receipt: { scope: "project", scopeId: s.projectId },
      });

      const pinned = await createLibrary("Attached release fixture");
      await grantDocumentAttachmentAsHuman(db, human, {
        documentId: pinned.id,
        taskId: s.taskId,
        revisionId: pinned.revision.id,
        role: "reference",
        agentAccess: "edit",
      });
      await expect(
        deleteDocumentAsHuman(db, human, {
          documentId: pinned.id,
          version: pinned.version,
          rationale: "",
        }),
      ).resolves.toMatchObject({ released: true, version: pinned.version });
      expect(
        await db
          .select({
            retentionState: documents.retentionState,
            releaseRationale: documents.releaseRationale,
          })
          .from(documents)
          .where(eq(documents.id, pinned.id)),
      ).toEqual([
        { retentionState: "released", releaseRationale: DEFAULT_MEMBER_DELETE_RATIONALE },
      ]);
      await expect(
        deleteDocumentAsHuman(db, human, {
          documentId: pinned.id,
          version: pinned.version,
          rationale: "Again.",
        }),
      ).rejects.toThrow(/already deleted from the Library/);

      // Discovery hides it; the attaching task keeps it, and its agent still writes through the grant.
      const projectWide = await mcpListDocuments(db, session, { scope: "project" });
      expect(projectWide.documents.map((doc) => doc.id)).not.toContain(pinned.wire);
      const searched = await mcpListDocuments(db, session, {
        scope: "project",
        query: "Attached release fixture",
      });
      expect(searched.documents).toEqual([]);
      const taskScoped = await mcpListDocuments(db, session, { scope: "task" });
      expect(taskScoped.documents.map((doc) => doc.id)).toContain(pinned.wire);
      const attachable = async (taskId: string) =>
        (await listAttachableDocuments(db, { taskId, userId: s.userId })).map(
          (doc) => doc.documentId,
        );
      expect(await attachable(s.taskId)).toContain(pinned.id);
      expect(await attachable(otherTaskId)).not.toContain(pinned.id);
      expect(await attachable(otherTaskId)).not.toContain(unpinned.id);
      const written = await mcpUpdateDocument(db, session, {
        document_id: pinned.wire,
        version: pinned.version,
        title: "Attached release fixture, edited",
        rationale: "The grant still allows edits.",
      });
      expect(written.version).toBe(pinned.version + 1);
      expect(
        await db
          .select({ retentionState: documents.retentionState })
          .from(documents)
          .where(eq(documents.id, pinned.id)),
      ).toEqual([{ retentionState: "released" }]);

      // An explicit retention policy still refuses, and leaves the document alone.
      const policy = await createLibrary("Policy-pinned fixture");
      await db
        .update(documents)
        .set({ retentionState: "pinned" })
        .where(eq(documents.id, policy.id));
      await expect(
        deleteDocumentAsHuman(db, human, {
          documentId: policy.id,
          version: policy.version,
          rationale: "",
        }),
      ).rejects.toThrow(/explicit retention policy/);
      expect(
        await db
          .select({ retentionState: documents.retentionState })
          .from(documents)
          .where(eq(documents.id, policy.id)),
      ).toEqual([{ retentionState: "pinned" }]);
    });

    it("audits agent writes and member promotion and deletion with rationale and body patches", async () => {
      const human = { projectId: s.projectId, userId: s.userId };
      const created = await mcpCreateDocument(db, session, {
        title: "Agent audit",
        kind: "tech-spec",
        body: "## Goals\n\nBefore.",
        rationale: "Start the durable spec.",
      });

      const updated = await mcpUpdateDocument(db, session, {
        document_id: created.wire,
        version: created.version,
        title: "Agent audit renamed",
        rationale: "Use the accepted title.",
      });
      expect(updated).toMatchObject({ title: "Agent audit renamed", version: created.version + 1 });
      const edited = await mcpUpdateDocument(db, session, {
        document_id: created.wire,
        version: updated.version,
        body: "## Goals\n\nAfter.",
        rationale: "Record the approved goal.",
      });
      const promoted = await promoteDocumentAsHuman(db, human, {
        documentId: created.id,
        version: edited.version,
        rationale: "Keep the edited spec in the Library.",
      });
      await expect(
        deleteDocumentAsHuman(db, human, {
          documentId: promoted.id,
          version: promoted.version,
          rationale: "The user requested permanent removal.",
        }),
      ).resolves.toMatchObject({ released: false, version: promoted.version + 1 });

      const rows = await db
        .select()
        .from(documentChangelog)
        .where(eq(documentChangelog.documentIdSnapshot, created.id))
        .orderBy(asc(documentChangelog.documentVersion));
      expect(rows.map((row) => row.action)).toEqual([
        "create",
        "update",
        "update",
        "promote",
        "delete",
      ]);
      expect(rows.map((row) => row.rationale)).toEqual([
        "Start the durable spec.",
        "Use the accepted title.",
        "Record the approved goal.",
        "Keep the edited spec in the Library.",
        "The user requested permanent removal.",
      ]);
      expect(rows.map(({ agentId, userId }) => ({ agentId, userId }))).toEqual([
        { agentId: s.coordinator.id, userId: null },
        { agentId: s.coordinator.id, userId: null },
        { agentId: s.coordinator.id, userId: null },
        { agentId: null, userId: s.userId },
        { agentId: null, userId: s.userId },
      ]);
      // Create: the whole body arrives as additions; the title is a null → value change.
      expect(rows[0]?.diff).toMatchObject({
        type: "document",
        title: { old: null, new: "Agent audit" },
        kind: { old: null, new: "tech-spec" },
      });
      expect(rows[0]?.diff.body?.patch).toContain("+## Goals");
      expect(rows[0]?.diff.body?.patch).toContain("+Before.");
      // A rename touches no prose, so the row carries no body patch at all.
      expect(rows[1]?.diff).toEqual({
        type: "document",
        title: { old: "Agent audit", new: "Agent audit renamed" },
      });
      expect(rows[2]?.diff.body?.patch).toContain("-Before.");
      expect(rows[2]?.diff.body?.patch).toContain("+After.");
      expect(rows[2]?.diff).not.toHaveProperty("title");
      expect(rows[4]).toMatchObject({
        documentId: null,
        documentIdSnapshot: created.id,
        projectId: s.projectId,
        documentVersion: promoted.version + 1,
      });
      // Delete: the prose is recoverable from the audit log as a patch to nothing.
      expect(rows[4]?.diff).toMatchObject({
        title: { old: "Agent audit renamed", new: null },
        kind: { old: "tech-spec", new: null },
      });
      expect(rows[4]?.diff.body?.patch).toContain("-## Goals");
      expect(rows[4]?.diff.body?.patch).toContain("-After.");
      expect(await db.select().from(documents).where(eq(documents.id, created.id))).toHaveLength(0);
    });

    it("saves a human whole-body edit at an exact version and audits it as the user", async () => {
      const created = await mcpCreateDocument(db, session, {
        title: "Human save",
        body: "## Stable\n\nBefore.\n\n## Remove\n\nGone.",
        rationale: "Seed the human-edit fixture.",
      });

      const saved = await saveDocumentAsHuman(
        db,
        { projectId: s.projectId, userId: s.userId },
        {
          documentId: created.id,
          version: created.version,
          title: "Human save renamed",
          kind: "product-spec",
          body: "## Stable\r\n\r\nAfter.\r\n\r\n## New\r\n\r\nAdded.\r\n",
          rationale: "Apply the editor save.",
        },
      );
      expect(saved.version).toBe(created.version + 1);
      expect(saved.body).toBe("## Stable\n\nAfter.\n\n## New\n\nAdded.");
      expect(saved.kind).toBe("product-spec");
      const revisions = await db
        .select()
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, created.id))
        .orderBy(asc(documentRevisions.version));
      expect(revisions.map((revision) => revision.canonicalMarkdown)).toEqual([
        created.body,
        saved.body,
      ]);
      expect(revisions.map((revision) => revision.kind)).toEqual([
        GENERAL_DOCUMENT_KIND_NAME,
        "product-spec",
      ]);
      expect(revisions[1]).toMatchObject({ sourceKind: "user", actorUserId: s.userId });

      const [change] = await db
        .select()
        .from(documentChangelog)
        .where(
          and(
            eq(documentChangelog.documentIdSnapshot, created.id),
            eq(documentChangelog.documentVersion, saved.version),
          ),
        );
      expect(change).toMatchObject({
        action: "update",
        agentId: null,
        userId: s.userId,
        rationale: "Apply the editor save.",
        diff: {
          title: { old: "Human save", new: "Human save renamed" },
          kind: { old: GENERAL_DOCUMENT_KIND_NAME, new: "product-spec" },
        },
      });
      expect(change?.diff.body?.patch).toContain("-## Remove");
      expect(change?.diff.body?.patch).toContain("+## New");

      await expect(
        saveDocumentAsHuman(
          db,
          { projectId: s.projectId, userId: s.userId },
          {
            documentId: created.id,
            version: created.version,
            title: "Stale overwrite",
            kind: GENERAL_DOCUMENT_KIND_NAME,
            body: "",
            rationale: "This must not land.",
          },
        ),
      ).rejects.toThrow(/conflict/i);
      expect(
        await db
          .select()
          .from(documentChangelog)
          .where(eq(documentChangelog.documentIdSnapshot, created.id)),
      ).toHaveLength(2);
    });

    it("refuses human deletion while a document remains in task placement", async () => {
      const created = await mcpCreateDocument(db, session, {
        title: "Task document delete refusal",
        body: "## A\n\nx",
        rationale: "Seed the task-placement refusal fixture.",
      });

      await expect(
        deleteDocumentAsHuman(
          db,
          { projectId: s.projectId, userId: s.userId },
          {
            documentId: created.id,
            version: created.version,
            rationale: "Attempt deletion without Library placement.",
          },
        ),
      ).rejects.toThrow(/only Library documents/i);

      expect(await db.select().from(documents).where(eq(documents.id, created.id))).toMatchObject([
        { placement: "task", taskId: s.taskId, version: created.version },
      ]);
      const rows = await db
        .select()
        .from(documentChangelog)
        .where(eq(documentChangelog.documentIdSnapshot, created.id));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action: "create",
        documentId: created.id,
        documentIdSnapshot: created.id,
        projectId: s.projectId,
        agentId: s.coordinator.id,
        userId: null,
      });
    });

    it("promotes an orphan Canvas document before deletion and retains audit identity", async () => {
      const slack = await seedSlackIntegration(db, s, {
        integration: { externalWorkspaceId: "T_DOCUMENT_HUMAN_AUDIT" },
      });

      const ref = await seedSlackTaskChannel(db, s, {
        channel: "C_DOCUMENT_HUMAN_AUDIT",
        ts: "1700000000.000001",
      });
      const created = await mcpCreateDocument(db, session, {
        title: "Canvas delete",
        kind: CANVAS_DOCUMENT_KIND_NAME,
        body: "## A\n\nx",
        rationale: "Seed the canvas delete fixture.",
      });
      await runCanvasSyncDrainLane(db);
      const bindingId = ownedBindingId(created.id, 1);
      await seedActiveCanvasBinding(db, {
        accountId: s.accountId,
        projectId: s.projectId,
        bindingId,
        documentId: created.id,
        documentRevisionId: created.revision.id,
        accountIntegrationId: slack.integration.id,
        projectIntegrationId: slack.binding.id,
        providerScopeId: slack.providerScopeId,
        externalId: "F_CANVAS",
        refId: ref.id,
        principal: { kind: "channel", id: "C_DOCUMENT_HUMAN_AUDIT" },
      });

      const promoted = await promoteDocumentAsHuman(
        db,
        { projectId: s.projectId, userId: s.userId },
        {
          documentId: created.id,
          version: created.version,
          rationale: "Move the orphan Canvas document into the Library.",
        },
      );
      expect(promoted).toMatchObject({
        id: created.id,
        placement: "library",
        version: created.version + 1,
        body: "## A\n\nx",
        backing: { kind: "native" },
        retention: { pinned: false, reasons: [] },
        sourceTask: {
          id: s.taskId,
          wire: formatTaskRef(s.projectSlug, s.taskNumber),
          deleted: false,
        },
      });
      expect(await db.select().from(documents).where(eq(documents.id, created.id))).toMatchObject([
        { placement: "library", taskId: null, version: promoted.version },
      ]);
      // The promotion revision is the body verbatim, from `documents.body`.
      const [promotedRevision] = await db
        .select()
        .from(documentRevisions)
        .where(eq(documentRevisions.id, promoted.revision.id));
      expect(promotedRevision).toMatchObject({
        version: promoted.version,
        canonicalMarkdown: "## A\n\nx",
      });

      expect((await readCanvasMirror(db, created.id)).mirror).toMatchObject({
        generation: 1,
        status: "active",
        sourceTaskId: null,
        integrationId: slack.binding.id,
        refId: ref.id,
        canvasId: "F_CANVAS",
      });
      await runCanvasSyncDrainLane(db);
      expect(await readCanvasWorkRow(db, bindingId)).toMatchObject({
        targetVersion: promoted.version,
      });
      const [promotionAudit] = await db
        .select()
        .from(documentChangelog)
        .where(
          and(
            eq(documentChangelog.documentIdSnapshot, created.id),
            eq(documentChangelog.documentVersion, promoted.version),
          ),
        );
      const createdRef = parseUncRef(created.wire);
      if (createdRef?.kind !== "document") {
        throw new Error("created document ref is malformed");
      }
      expect(promotionAudit).toMatchObject({
        documentId: created.id,
        documentIdSnapshot: created.id,
        projectId: s.projectId,
        documentSeq: createdRef.documentSequence,
        documentVersion: promoted.version,
        taskId: s.taskId,
        agentId: null,
        userId: s.userId,
        action: "promote",
        rationale: "Move the orphan Canvas document into the Library.",
        diff: { type: "document", placement: { old: "task", new: "library" } },
      });
      expect(promotionAudit?.diff).not.toHaveProperty("body");

      const deleted = await deleteDocumentAsHuman(
        db,
        { projectId: s.projectId, userId: s.userId },
        {
          documentId: created.id,
          version: promoted.version,
          rationale: "Remove the document and its remote projection.",
        },
      );
      expect(deleted).toMatchObject({
        id: created.id,
        version: promoted.version + 1,
        projectId: s.projectId,
      });

      expect(await readCanvasMirror(db, created.id)).toEqual({ mirror: null, refresh: null });
      expect((await readCanvasBindingRow(db, bindingId))?.binding).toMatchObject({
        documentId: null,
        desiredDocumentRevisionId: null,
        appliedDocumentRevisionId: null,
        state: "provisioning",
      });
      expect(await readCanvasWorkRow(db, bindingId)).toMatchObject({
        targetVersion: deleted.version,
        abandon: false,
      });
      const [audit] = await db
        .select()
        .from(documentChangelog)
        .where(
          and(
            eq(documentChangelog.documentIdSnapshot, created.id),
            eq(documentChangelog.documentVersion, deleted.version),
          ),
        );
      expect(audit).toMatchObject({
        documentId: null,
        documentIdSnapshot: created.id,
        projectId: s.projectId,
        documentSeq: createdRef.documentSequence,
        documentVersion: deleted.version,
        taskId: null,
        agentId: null,
        userId: s.userId,
        action: "delete",
        rationale: "Remove the document and its remote projection.",
      });
      expect(audit?.diff.body?.patch).toContain("-## A");
      expect(audit?.diff.body?.patch).toContain("-x");
      expect(await db.select().from(documents).where(eq(documents.id, created.id))).toHaveLength(0);
      const actions = await db
        .select({ action: documentChangelog.action, userId: documentChangelog.userId })
        .from(documentChangelog)
        .where(eq(documentChangelog.documentIdSnapshot, created.id))
        .orderBy(asc(documentChangelog.documentVersion));
      expect(actions).toEqual([
        { action: "create", userId: null },
        { action: "promote", userId: s.userId },
        { action: "delete", userId: s.userId },
      ]);

      const editable = await mcpCreateDocument(db, session, {
        title: "Editable Canvas delete refusal",
        kind: CANVAS_DOCUMENT_KIND_NAME,
        body: "## Goal\n\nKeep provider authority.",
        rationale: "Seed the editable deletion refusal.",
      });
      await runCanvasSyncDrainLane(db);
      const editableBindingId = ownedBindingId(editable.id, 1);
      await seedActiveCanvasBinding(db, {
        accountId: s.accountId,
        projectId: s.projectId,
        bindingId: editableBindingId,
        documentId: editable.id,
        documentRevisionId: editable.revision.id,
        accountIntegrationId: slack.integration.id,
        projectIntegrationId: slack.binding.id,
        providerScopeId: slack.providerScopeId,
        externalId: "F_EDITABLE_DELETE_REFUSAL",
        refId: ref.id,
        principal: { kind: "channel", id: "C_DOCUMENT_HUMAN_AUDIT" },
        bindingState: "live",
        conversionPhase: "editable",
      });
      const editableLibrary = await promoteDocumentAsHuman(
        db,
        { projectId: s.projectId, userId: s.userId },
        {
          documentId: editable.id,
          version: editable.version,
          rationale: "Move the editable document into the Library.",
        },
      );
      await expect(
        deleteDocumentAsHuman(
          db,
          { projectId: s.projectId, userId: s.userId },
          {
            documentId: editable.id,
            version: editableLibrary.version,
            rationale: "Attempt to delete provider-backed content.",
          },
        ),
      ).rejects.toThrow(/provider-backed|read-only|retained/i);
      expect(
        await db.select().from(documentBindings).where(eq(documentBindings.id, editableBindingId)),
      ).toMatchObject([{ state: "live", documentId: editable.id }]);
      expect(
        await db
          .select()
          .from(slackCanvasBindingState)
          .where(eq(slackCanvasBindingState.bindingId, editableBindingId)),
      ).toMatchObject([{ conversionPhase: "editable" }]);
    });
  });
});

describe("document-diffs", () => {
  function command(
    session: ReturnType<typeof buildMcpSession>,
    tool: "create_document" | "update_document",
    index: number,
  ) {
    return documentProposalMutationCommand(session, tool, index);
  }

  function sourceRequest(token: string) {
    return new Request(`http://localhost/api/task-ref-source?token=${encodeURIComponent(token)}`);
  }

  describe("document proposal reads and changed-fields diffs", () => {
    let cleanup: (() => Promise<void>) | undefined;

    afterEach(async () => cleanup?.());

    it("reads a reserved create proposal without making the document live", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const scaffold = await scaffoldTask(db, { taskNumber: 2301, taskSlug: "proposal-read" });
      const session = buildMcpSession(scaffold, "coordinator");
      const created = await createDocumentProposal(
        db,
        session,
        {
          title: "Reserved proposal",
          kind: "general",
          body: "# Draft\n\nStill under review.",
          rationale: "Draft it.",
        },
        command(session, "create_document", 1),
      );

      await expect(resolveMcpDocumentRead(db, session, created.result_ref)).resolves.toMatchObject({
        ref: created.result_ref,
        title: "Reserved proposal",
        kind: "general",
        body: "# Draft\n\nStill under review.",
        revisionId: null,
        source: { placement: "task", backing: "native" },
      });
    });

    it("renders cumulative, identical, metadata-only, and body-only diffs", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const scaffold = await scaffoldTask(db, { taskNumber: 2302, taskSlug: "proposal-diffs" });
      const session = buildMcpSession(scaffold, "coordinator");
      await db.insert(documentKinds).values({
        id: ulid(),
        projectId: scaffold.projectId,
        name: "brief",
        description: "A short brief",
      });
      const approved = await createDocumentAsHuman(
        db,
        { projectId: scaffold.projectId, userId: scaffold.userId },
        {
          placement: "task",
          taskId: scaffold.taskId,
          title: "Approved",
          kind: "general",
          body: "Line one.\nLine two.",
          rationale: "Create the approved base.",
        },
      );

      const metadata = await updateDocumentProposal(
        db,
        session,
        {
          ref: approved.resultRef,
          title: "Proposed",
          kind: "brief",
          rationale: "Change metadata.",
        },
        command(session, "update_document", 2),
      );
      const cumulative = await updateDocumentProposal(
        db,
        session,
        {
          ref: metadata.result_ref,
          body: "Line one.\nChanged line.",
          rationale: "Change the body too.",
        },
        command(session, "update_document", 3),
      );
      const identical = await updateDocumentProposal(
        db,
        session,
        { ref: approved.resultRef, rationale: "Record an identical snapshot." },
        command(session, "update_document", 4),
      );
      const bodyOnly = await updateDocumentProposal(
        db,
        session,
        {
          ref: approved.resultRef,
          body: "A body-only change.",
          rationale: "Change only the body.",
        },
        command(session, "update_document", 5),
      );

      const cumulativeDiff = await resolveDocumentDiff(db, session, {
        ref: cumulative.result_ref,
      });
      expect(cumulativeDiff.body).toContain("title-before: Approved\ntitle-after: Proposed");
      expect(cumulativeDiff.body).toContain("kind-before: general\nkind-after: brief");
      expect(cumulativeDiff.body).toContain(`--- ${approved.resultRef}`);
      expect(cumulativeDiff.body).toContain(`+++ ${cumulative.result_ref}`);
      expect(cumulativeDiff.body).toContain("-Line two.");
      expect(cumulativeDiff.body).toContain("+Changed line.");

      const metadataDiff = await resolveDocumentDiff(db, session, { ref: metadata.result_ref });
      expect(metadataDiff.body).toContain("title-before: Approved");
      expect(metadataDiff.body).toContain("kind-before: general");
      expect(metadataDiff.body).not.toContain("\n--- ");

      const identicalDiff = await resolveDocumentDiff(db, session, { ref: identical.result_ref });
      expect(identicalDiff.body).toMatch(/\nto: .*\/proposal\/3\nno changes\n$/);

      const bodyDiff = await resolveDocumentDiff(db, session, { ref: bodyOnly.result_ref });
      expect(bodyDiff.body).not.toContain("title-before:");
      expect(bodyDiff.body).not.toContain("kind-before:");
      expect(bodyDiff.body).toContain(`--- ${approved.resultRef}`);

      const nextRevision = await mcpUpdateDocument(db, session, {
        document_id: approved.wire,
        version: approved.version,
        body: "Committed second revision.",
        rationale: "Create an exact revision pair.",
      });
      const revisionDiff = await resolveDocumentDiff(db, session, {
        ref: nextRevision.resultRef,
        against: approved.resultRef,
      });
      expect(revisionDiff).toMatchObject({
        documentRef: approved.wire,
        fromRef: approved.resultRef,
        toRef: nextRevision.resultRef,
      });
      expect(revisionDiff.body).toContain(`--- ${approved.resultRef}`);
      expect(revisionDiff.body).toContain(`+++ ${nextRevision.resultRef}`);
    });

    it("refuses cross-document operands and fences proposal and diff downloads after revoke", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const source = await scaffoldTask(db, { taskNumber: 2303, taskSlug: "diff-source" });
      const host = await scaffoldTask(db, {
        accountId: source.accountId,
        userId: source.userId,
        taskNumber: 2304,
        taskSlug: "diff-host",
      });
      const sourceHuman = { projectId: source.projectId, userId: source.userId };
      const first = await createDocumentAsHuman(db, sourceHuman, {
        placement: "library",
        title: "First",
        kind: "general",
        body: "Before.",
        rationale: "Create first.",
      });
      const second = await createDocumentAsHuman(db, sourceHuman, {
        placement: "library",
        title: "Second",
        kind: "general",
        body: "Other.",
        rationale: "Create second.",
      });
      await grantDocumentAttachmentAsHuman(db, sourceHuman, {
        documentId: first.id,
        taskId: host.taskId,
        revisionId: first.revision.id,
        role: "reference",
        agentAccess: "edit",
      });
      await grantDocumentAttachmentAsHuman(db, sourceHuman, {
        documentId: second.id,
        taskId: host.taskId,
        revisionId: second.revision.id,
        role: "reference",
        agentAccess: "edit",
      });
      const session = buildMcpSession(host, "coordinator");
      const proposal = await updateDocumentProposal(
        db,
        session,
        { ref: first.resultRef, body: "After.", rationale: "Propose a change." },
        command(session, "update_document", 6),
      );
      await expect(
        resolveDocumentDiff(db, session, { ref: proposal.result_ref, against: second.resultRef }),
      ).rejects.toThrow(/same document/i);

      const diff = await resolveDocumentDiff(db, session, { ref: proposal.result_ref });
      const runtime = await createTestRuntime(db, {
        accountId: host.accountId,
      });
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({ runtimeId: runtime.runtimeId, turnIncarnationId: incarnation })
        .where(eq(agents.id, host.coordinator.id));
      const owner = {
        taskId: host.taskId,
        agentId: host.coordinator.id,
        runtimeId: runtime.runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: incarnation,
      };
      const proposalToken = await signDocumentTaskRefSourceToken({
        ...owner,
        sourceKind: "document_proposal",
        proposalId: diff.toSource.id,
      });
      const diffToken = await signDocumentTaskRefSourceToken({
        ...owner,
        sourceKind: "document_diff",
        fromSource: diff.fromSource,
        toSource: diff.toSource,
      });
      expect((await GET(sourceRequest(proposalToken))).status).toBe(200);
      expect((await GET(sourceRequest(diffToken))).status).toBe(200);
      expect(
        (
          await GET(
            sourceRequest(
              await signDocumentTaskRefSourceToken({
                ...owner,
                executionGeneration: 99,
                sourceKind: "document_proposal",
                proposalId: diff.toSource.id,
              }),
            ),
          )
        ).status,
      ).toBe(404);

      const unavailableProposal = await updateDocumentProposal(
        db,
        session,
        {
          ref: first.resultRef,
          body: "This immutable source will be removed.",
          rationale: "Create an unavailable-source fixture.",
        },
        command(session, "update_document", 7),
      );
      const unavailableDiff = await resolveDocumentDiff(db, session, {
        ref: unavailableProposal.result_ref,
      });
      const unavailableProposalToken = await signDocumentTaskRefSourceToken({
        ...owner,
        sourceKind: "document_proposal",
        proposalId: unavailableDiff.toSource.id,
      });
      const unavailableDiffToken = await signDocumentTaskRefSourceToken({
        ...owner,
        sourceKind: "document_diff",
        fromSource: unavailableDiff.fromSource,
        toSource: unavailableDiff.toSource,
      });
      expect((await GET(sourceRequest(unavailableProposalToken))).status).toBe(200);
      expect((await GET(sourceRequest(unavailableDiffToken))).status).toBe(200);
      await db
        .delete(documentProposals)
        .where(eq(documentProposals.id, unavailableDiff.toSource.id));
      await expect(
        resolveMcpDocumentRead(db, session, unavailableProposal.result_ref),
      ).rejects.toThrow(/unavailable|not found/i);
      await expect(
        resolveDocumentDiff(db, session, { ref: unavailableProposal.result_ref }),
      ).rejects.toThrow(/unavailable|not found/i);
      expect((await GET(sourceRequest(unavailableProposalToken))).status).toBe(404);
      expect((await GET(sourceRequest(unavailableDiffToken))).status).toBe(404);

      await revokeDocumentAttachmentAsHuman(db, sourceHuman, {
        documentId: first.id,
        taskId: host.taskId,
      });
      expect((await GET(sourceRequest(proposalToken))).status).toBe(404);
      expect((await GET(sourceRequest(diffToken))).status).toBe(404);
    });
  });
});

describe("document attachment write boundary", () => {
  it.each([
    "upload://12345678-1234-1234-1234-123456789abc",
    "unc://unc/artifact/1",
    "File:upload://12345678-1234-1234-1234-123456789abc",
    "File:unc://unc/artifact/42",
  ])("rejects %s and allows a clean repair", async (ref) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldTask(db);
      const human = { projectId: f.projectId, userId: f.userId };
      const input = {
        placement: "task" as const,
        taskId: f.taskId,
        title: "Repair",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: ref,
        rationale: "Test",
      };
      await expect(createDocumentAsHuman(db, human, input)).rejects.toThrow("cannot contain");
      const session = buildMcpSession(f, "coordinator");
      await expect(
        mcpCreateDocument(db, session, { title: input.title, body: ref, rationale: "Test" }),
      ).rejects.toThrow("cannot contain");
      const doc = await createDocumentAsHuman(db, human, { ...input, body: "Clean" });
      await expect(
        mcpUpdateDocument(db, session, {
          document_id: doc.wire,
          version: doc.version,
          body: ref,
          rationale: "Test",
        }),
      ).rejects.toThrow("cannot contain");

      await db.update(documents).set({ body: ref }).where(eq(documents.id, doc.id));
      await db
        .update(documentRevisions)
        .set({ canonicalMarkdown: ref })
        .where(eq(documentRevisions.id, doc.revision.id));
      await expect(
        mcpUpdateDocument(db, session, {
          document_id: doc.wire,
          version: doc.version,
          title: "Rename",
          rationale: "Test",
        }),
      ).rejects.toThrow("cannot contain");
      await expect(
        updateDocumentProposal(
          db,
          session,
          { ref: doc.resultRef, body: ref, rationale: "Test" },
          documentProposalMutationCommand(session, "update_document", 1),
        ),
      ).rejects.toThrow("cannot contain");
      await expect(
        saveDocumentAsHuman(db, human, {
          documentId: doc.id,
          version: doc.version,
          title: "Rename",
          kind: doc.kind,
          body: ref,
          rationale: "Test",
        }),
      ).rejects.toThrow("cannot contain");
      const repaired = await saveDocumentAsHuman(db, human, {
        documentId: doc.id,
        version: doc.version,
        title: "Rename",
        kind: doc.kind,
        body: "Clean replacement",
        rationale: "Repair",
      });
      expect(repaired.body).toBe("Clean replacement");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("task document human participation", () => {
  it.each(["create", "promote"] as const)(
    "enrolls the human at task document %s without changing task authorship",
    async (action) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false });
        const peerId = await createParticipationPeer(db, s.accountId);
        const created = await createDocumentAsHuman(
          db,
          { projectId: s.projectId, userId: action === "create" ? peerId : s.userId },
          {
            placement: "task",
            taskId: s.taskId,
            title: "Shared specification",
            kind: GENERAL_DOCUMENT_KIND_NAME,
            body: "# Scope\n\nCollaborate.",
            rationale: "Capture task scope.",
          },
        );
        if (action === "promote") {
          await expectTaskParticipation(db, s.taskId, s.userId);
          await promoteDocumentAsHuman(
            db,
            { projectId: s.projectId, userId: peerId },
            {
              documentId: created.id,
              version: created.version,
              rationale: "Share the task specification.",
            },
          );
        }
        await expectTaskParticipation(db, s.taskId, s.userId, [peerId]);
        expect((await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.createdBy).toBe(
          s.userId,
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
