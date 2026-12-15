import { lockDocumentMemberProjects } from "@/server/engine/goal-document-staging";
import { activeDocumentTaskAttachmentSql } from "@/server/db/task-attachment-rows";
import { createParticipationPeer } from "../helpers/task-participation";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { seedMcpSecrets } from "../helpers/secrets";
import { afterEach, describe, expect, it } from "vitest";
import { and, asc, desc, eq } from "drizzle-orm";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerMcpTools } from "@/server/mcp/register-tools";
import { ulid } from "ulid";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import {
  accountIntegrations,
  documentBindings,
  documentObservations,
  events,
  members,
  projectLinks,
  projectIntegrations,
  projects,
  tasks,
  taskAttachments,
  documentProposals,
  documents,
} from "@/server/db/schema";
import {
  advanceDocumentAttachmentAsHuman,
  grantDocumentAttachmentAsHuman,
  listAttachableDocuments,
  listTaskDocumentAttachments,
  revokeDocumentAttachmentAsHuman,
  updateDocumentAttachmentAccessAsHuman,
  type DocumentAttachmentNoticeTrigger,
} from "@/server/engine/document-attachments";
import {
  createDocumentAsHuman,
  mcpListDocuments,
  resolveMcpDocumentRead,
  saveDocumentAsHuman,
  attachDocumentAsHuman,
  detachDocumentAsHuman,
  loadDocumentAuthorityProjections,
} from "@/server/engine/documents";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedProviderDocumentBinding } from "../helpers/provider";
import { formatDocumentProposalRef, parseDocumentTaskRefSource, parseUncRef } from "@/lib/unc-ref";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
  hashDocumentMutationRequest,
  updateDocumentProposal,
} from "@/server/engine/document-proposals";
import { parseDocumentInvocationCallId } from "@/server/mcp/command-id";

describe("document-attachments", () => {
  interface SameAccountFixture {
    source: ScaffoldResult;
    host: ScaffoldResult;
    first: Awaited<ReturnType<typeof createDocumentAsHuman>>;
    second: Awaited<ReturnType<typeof createDocumentAsHuman>>;
  }

  function expectNotice(
    notice: DocumentAttachmentNoticeTrigger | null,
    expected: Omit<DocumentAttachmentNoticeTrigger, "notificationId">,
  ): void {
    if (notice === null) throw new Error("expected an attachment notice");
    const { notificationId, ...payload } = notice;
    expect(notificationId).toMatch(/^document-attachment:[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    expect(payload).toEqual(expected);
  }

  async function sameAccountFixture(db: TestDb): Promise<SameAccountFixture> {
    const source = await scaffoldTask(db, {
      taskNumber: 1201,
      taskSlug: "attachment-source",
      withWorker: false,
    });
    const host = await scaffoldTask(db, {
      accountId: source.accountId,
      userId: source.userId,
      taskNumber: 1202,
      taskSlug: "attachment-host",
      withWorker: false,
    });
    const actor = { projectId: source.projectId, userId: source.userId };
    const first = await createDocumentAsHuman(db, actor, {
      placement: "library",
      title: "Attached source",
      kind: GENERAL_DOCUMENT_KIND_NAME,
      body: "# Attached\n\nRevision one.",
      rationale: "Create an attachment fixture.",
    });
    const second = await createDocumentAsHuman(db, actor, {
      placement: "library",
      title: "Unattached source",
      kind: GENERAL_DOCUMENT_KIND_NAME,
      body: "# Private to its project",
      rationale: "Create an isolation fixture.",
    });
    return { source, host, first, second };
  }

  describe("document attachment authority", () => {
    let cleanup: (() => Promise<void>) | undefined;

    afterEach(async () => cleanup?.());

    it("reuses member locks only for the same actor, projects and exact transaction", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const { source, host } = await sameAccountFixture(db);
      const other = await scaffoldTask(db, { withWorker: false });
      await expect(
        db.transaction(async (tx) => {
          await expect(
            tx.transaction(async (child) => {
              await lockDocumentMemberProjects(child, [source.projectId], source.userId);
              throw new Error("rollback member locks");
            }),
          ).rejects.toThrow("rollback member locks");

          await tx.delete(members).where(eq(members.id, source.membershipId));
          await lockDocumentMemberProjects(tx, [source.projectId], source.userId);
        }),
      ).rejects.toThrow("project membership is no longer active");

      await db.transaction(async (tx) => {
        await lockDocumentMemberProjects(tx, [source.projectId, host.projectId], source.userId);
        await lockDocumentMemberProjects(tx, [host.projectId], source.userId, undefined, [
          source.accountId,
        ]);
        await expect(
          lockDocumentMemberProjects(tx, [source.projectId], other.userId),
        ).rejects.toThrow("project membership is no longer active");
        await expect(
          lockDocumentMemberProjects(tx, [source.projectId, other.projectId], source.userId),
        ).rejects.toThrow("project membership is no longer active");
        await expect(
          tx.transaction(async (child) => {
            await child.delete(members).where(eq(members.id, source.membershipId));
            await lockDocumentMemberProjects(child, [source.projectId], source.userId);
          }),
        ).rejects.toThrow("project membership is no longer active");
      });
    });

    it("keeps a repeated grant sticky and emits one exact event and notice per real change", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const { source, host, first } = await sameAccountFixture(db);
      const actor = { projectId: source.projectId, userId: source.userId };

      const granted = await grantDocumentAttachmentAsHuman(db, actor, {
        documentId: first.id,
        taskId: host.taskId,
        revisionId: first.revision.id,
        role: "reference",
        agentAccess: "read",
      });
      expect(granted.changed).toBe(true);
      expect(granted.attachment.firstConsumedRevisionId).toBe(first.revision.id);
      expectNotice(granted.notice, {
        taskId: host.taskId,
        attachmentId: granted.attachment.id,
        documentProjectId: source.projectId,
        documentId: first.id,
        operation: "grant",
        previousRevisionRef: null,
        nextRevisionRef: first.resultRef,
      });

      const updated = await saveDocumentAsHuman(db, actor, {
        documentId: first.id,
        version: first.version,
        title: first.title,
        kind: first.kind,
        body: "# Attached\n\nRevision two.",
        rationale: "Move the source without refreshing a sticky grant.",
      });
      const repeated = await grantDocumentAttachmentAsHuman(db, actor, {
        documentId: first.id,
        taskId: host.taskId,
        revisionId: updated.revision.id,
        role: "dependency",
        agentAccess: "edit",
      });
      expect(repeated).toEqual({ attachment: granted.attachment, changed: false, notice: null });
      expect(repeated.attachment).toMatchObject({
        role: "reference",
        agentAccess: "read",
        consumedRevisionId: first.revision.id,
        firstConsumedRevisionId: first.revision.id,
      });

      const advanced = await advanceDocumentAttachmentAsHuman(db, actor, {
        documentId: first.id,
        taskId: host.taskId,
        revisionId: updated.revision.id,
        expectedConsumedRevisionId: first.revision.id,
      });
      expect(advanced.changed).toBe(true);
      expect(advanced.attachment.firstConsumedRevisionId).toBe(first.revision.id);
      expectNotice(advanced.notice, {
        taskId: host.taskId,
        attachmentId: granted.attachment.id,
        documentProjectId: source.projectId,
        documentId: first.id,
        operation: "advance",
        previousRevisionRef: first.resultRef,
        nextRevisionRef: updated.resultRef,
      });
      await expect(
        advanceDocumentAttachmentAsHuman(db, actor, {
          documentId: first.id,
          taskId: host.taskId,
          revisionId: updated.revision.id,
          expectedConsumedRevisionId: first.revision.id,
        }),
      ).resolves.toMatchObject({ changed: false, notice: null });

      const revoked = await revokeDocumentAttachmentAsHuman(db, actor, {
        documentId: first.id,
        taskId: host.taskId,
      });
      expectNotice(revoked.notice, {
        taskId: host.taskId,
        attachmentId: granted.attachment.id,
        documentProjectId: source.projectId,
        documentId: first.id,
        operation: "revoke",
        previousRevisionRef: updated.resultRef,
        nextRevisionRef: null,
      });
      await expect(
        revokeDocumentAttachmentAsHuman(db, actor, {
          documentId: first.id,
          taskId: host.taskId,
        }),
      ).rejects.toThrow(/attachment not found/i);

      const attachmentEvents = await db
        .select({ source: events.source, payload: events.payload })
        .from(events)
        .where(
          and(
            eq(events.taskId, host.taskId),
            eq(events.eventType, "TaskDocumentAttachmentChanged"),
          ),
        )
        .orderBy(asc(events.id));
      expect(attachmentEvents).toEqual([
        {
          source: "user",
          payload: {
            type: "TaskDocumentAttachmentChanged",
            operation: "grant",
            attachmentId: granted.attachment.id,
            documentId: first.id,
            previousRevisionRef: null,
            nextRevisionRef: first.resultRef,
            actor: { kind: "user", id: source.userId },
            source: "human_attachment",
          },
        },
        {
          source: "user",
          payload: {
            type: "TaskDocumentAttachmentChanged",
            operation: "advance",
            attachmentId: granted.attachment.id,
            documentId: first.id,
            previousRevisionRef: first.resultRef,
            nextRevisionRef: updated.resultRef,
            actor: { kind: "user", id: source.userId },
            source: "human_attachment",
          },
        },
        {
          source: "user",
          payload: {
            type: "TaskDocumentAttachmentChanged",
            operation: "revoke",
            attachmentId: granted.attachment.id,
            documentId: first.id,
            previousRevisionRef: updated.resultRef,
            nextRevisionRef: null,
            actor: { kind: "user", id: source.userId },
            source: "human_attachment",
          },
        },
      ]);
    });

    it("starts a new first-consumed baseline when granting after revocation", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const { source, host, first } = await sameAccountFixture(db);
      const actor = { projectId: source.projectId, userId: source.userId };
      const target = { documentId: first.id, taskId: host.taskId };
      const initial = await grantDocumentAttachmentAsHuman(db, actor, {
        ...target,
        revisionId: first.revision.id,
        role: "reference",
        agentAccess: "read",
      });
      await revokeDocumentAttachmentAsHuman(db, actor, target);
      const next = await saveDocumentAsHuman(db, actor, {
        documentId: first.id,
        version: first.version,
        title: first.title,
        kind: first.kind,
        body: "Newly granted body",
        rationale: "Create the next grant baseline.",
      });
      const granted = await grantDocumentAttachmentAsHuman(db, actor, {
        ...target,
        revisionId: next.revision.id,
        role: "dependency",
        agentAccess: "edit",
      });
      expect(granted.attachment.id).not.toBe(initial.attachment.id);
      expect(granted.attachment).toMatchObject({
        firstConsumedRevisionId: next.revision.id,
        consumedRevisionId: next.revision.id,
      });
      const [revoked] = await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.id, initial.attachment.id));
      expect(revoked).toMatchObject({ firstConsumedRevisionId: first.revision.id });
      expect(revoked?.revokedAt).not.toBeNull();
    });

    it("updates access of an active attachment, keeps its revision, and keeps a later grant sticky", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const { source, host, first } = await sameAccountFixture(db);
      const actor = { projectId: source.projectId, userId: source.userId };
      const target = { documentId: first.id, taskId: host.taskId };

      await expect(
        updateDocumentAttachmentAccessAsHuman(db, actor, {
          ...target,
          role: "dependency",
          agentAccess: "edit",
        }),
      ).rejects.toThrow(/attachment not found/i);

      const granted = await grantDocumentAttachmentAsHuman(db, actor, {
        ...target,
        revisionId: first.revision.id,
        role: "reference",
        agentAccess: "read",
      });
      const moved = await saveDocumentAsHuman(db, actor, {
        documentId: first.id,
        version: first.version,
        title: first.title,
        kind: first.kind,
        body: "# Attached\n\nRevision two.",
        rationale: "Move the source past the consumed revision.",
      });

      const updated = await updateDocumentAttachmentAccessAsHuman(db, actor, {
        ...target,
        role: "dependency",
        agentAccess: "edit",
      });
      expect(updated.changed).toBe(true);
      expect(updated.attachment).toMatchObject({
        id: granted.attachment.id,
        role: "dependency",
        agentAccess: "edit",
        consumedRevisionId: first.revision.id,
        firstConsumedRevisionId: first.revision.id,
        revokedAt: null,
      });
      expectNotice(updated.notice, {
        taskId: host.taskId,
        attachmentId: granted.attachment.id,
        documentProjectId: source.projectId,
        documentId: first.id,
        operation: "access",
        previousRevisionRef: first.resultRef,
        nextRevisionRef: first.resultRef,
      });

      // Same values: no change, no fact.
      await expect(
        updateDocumentAttachmentAccessAsHuman(db, actor, {
          ...target,
          role: "dependency",
          agentAccess: "edit",
        }),
      ).resolves.toMatchObject({ changed: false, notice: null });

      // Toggling back to an earlier state is its own fact.
      await updateDocumentAttachmentAccessAsHuman(db, actor, {
        ...target,
        role: "dependency",
        agentAccess: "read",
      });
      await updateDocumentAttachmentAccessAsHuman(db, actor, {
        ...target,
        role: "dependency",
        agentAccess: "edit",
      });

      // A repeated grant still preserves the stored values.
      const repeated = await grantDocumentAttachmentAsHuman(db, actor, {
        ...target,
        revisionId: moved.revision.id,
        role: "reference",
        agentAccess: "read",
      });
      expect(repeated.changed).toBe(false);
      expect(repeated.attachment).toMatchObject({
        role: "dependency",
        agentAccess: "edit",
        consumedRevisionId: first.revision.id,
        firstConsumedRevisionId: first.revision.id,
      });

      const accessEvents = await db
        .select({ payload: events.payload })
        .from(events)
        .where(
          and(
            eq(events.taskId, host.taskId),
            eq(events.eventType, "TaskDocumentAttachmentChanged"),
          ),
        )
        .orderBy(asc(events.id));
      expect(accessEvents.map(({ payload }) => payload)).toEqual([
        expect.objectContaining({ operation: "grant" }),
        {
          type: "TaskDocumentAttachmentChanged",
          operation: "access",
          attachmentId: granted.attachment.id,
          documentId: first.id,
          previousRevisionRef: first.resultRef,
          nextRevisionRef: first.resultRef,
          previousAccess: { role: "reference", agentAccess: "read" },
          nextAccess: { role: "dependency", agentAccess: "edit" },
          actor: { kind: "user", id: source.userId },
          source: "human_attachment",
        },
        expect.objectContaining({
          operation: "access",
          nextAccess: { role: "dependency", agentAccess: "read" },
        }),
        expect.objectContaining({
          operation: "access",
          nextAccess: { role: "dependency", agentAccess: "edit" },
        }),
      ]);
    });

    it("refuses an access update after membership disappears or the attachment is revoked", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const { source, host, first } = await sameAccountFixture(db);
      const actor = { projectId: source.projectId, userId: source.userId };
      const target = { documentId: first.id, taskId: host.taskId };
      await grantDocumentAttachmentAsHuman(db, actor, {
        ...target,
        revisionId: first.revision.id,
        role: "reference",
        agentAccess: "read",
      });

      await revokeDocumentAttachmentAsHuman(db, actor, target);
      await expect(
        updateDocumentAttachmentAccessAsHuman(db, actor, {
          ...target,
          role: "dependency",
          agentAccess: "edit",
        }),
      ).rejects.toThrow(/attachment not found/i);

      await grantDocumentAttachmentAsHuman(db, actor, {
        ...target,
        revisionId: first.revision.id,
        role: "reference",
        agentAccess: "read",
      });
      await db.delete(members).where(eq(members.id, source.membershipId));
      await expect(
        updateDocumentAttachmentAccessAsHuman(db, actor, {
          ...target,
          role: "dependency",
          agentAccess: "edit",
        }),
      ).rejects.toThrow(/document not found|attachment task not found/i);
      const active = await db
        .select({
          role: taskAttachments.role,
          agentAccess: taskAttachments.agentAccess,
        })
        .from(taskAttachments)
        .where(activeDocumentTaskAttachmentSql(taskAttachments));
      expect(active).toEqual([{ role: "reference", agentAccess: "read" }]);
      const accessEvents = await db
        .select({ payload: events.payload })
        .from(events)
        .where(eq(events.eventType, "TaskDocumentAttachmentChanged"));
      expect(
        accessEvents.filter(
          ({ payload }) => "operation" in payload && payload.operation === "access",
        ),
      ).toEqual([]);
    });

    it("grants one same-account cross-project document without a project link and isolates reads and lists", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const { source, host, first, second } = await sameAccountFixture(db);
      const actor = { projectId: source.projectId, userId: source.userId };
      await grantDocumentAttachmentAsHuman(db, actor, {
        documentId: first.id,
        taskId: host.taskId,
        revisionId: first.revision.id,
        role: "reference",
        agentAccess: "read",
      });

      expect(await db.select().from(projectLinks)).toEqual([]);
      const session = buildMcpSession(host, "coordinator", {
        source: "client_mcp",
        taskDeliveryCode: "not_required",
      });
      await expect(resolveMcpDocumentRead(db, session, first.wire)).resolves.toMatchObject({
        ref: first.resultRef,
        body: first.body,
      });
      await expect(resolveMcpDocumentRead(db, session, first.resultRef)).resolves.toMatchObject({
        ref: first.resultRef,
        body: first.body,
      });
      await expect(resolveMcpDocumentRead(db, session, second.wire)).rejects.toThrow(/not found/i);

      // The `read` audit records the linked document's own project on both the
      // entity the row opens and the argument ref.
      type Handler = (
        input: Record<string, string>,
        extra: { requestId: string },
      ) => Promise<{ isError?: true }>;
      const handlers = new Map<string, Handler>();
      const server = {
        registerTool(name: string, _config: object, handler: Handler) {
          handlers.set(name, handler);
          return {};
        },
      } as never as McpServer;
      await registerMcpTools(server, db, session);
      const read = handlers.get("read");
      if (!read) throw new Error("read was not registered");
      expect((await read({ ref: first.resultRef }, { requestId: "linked-doc-read" })).isError).toBe(
        undefined,
      );
      const [audit] = await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, host.taskId), eq(events.eventType, "McpToolCall")))
        .orderBy(desc(events.id))
        .limit(1);
      expect(audit?.payload).toMatchObject({
        tool: "read",
        entityRef: { kind: "document", sourceRef: first.resultRef, projectId: source.projectId },
        targetProjectId: source.projectId,
      });

      const taskList = await mcpListDocuments(db, session, {});
      expect(taskList.documents.map((document) => document.id)).toEqual([first.wire]);
      expect(taskList.documents[0]).toMatchObject({
        attachment: {
          role: "reference",
          agentAccess: "read",
          consumedRevisionId: first.revision.id,
        },
        access: { read: true, edit: false },
      });
      expect((await mcpListDocuments(db, session, { scope: "project" })).documents).toEqual([]);

      await revokeDocumentAttachmentAsHuman(db, actor, {
        documentId: first.id,
        taskId: host.taskId,
      });
      await expect(resolveMcpDocumentRead(db, session, first.resultRef)).rejects.toThrow(
        /not found/i,
      );
      expect((await mcpListDocuments(db, session, {})).documents).toEqual([]);
    });

    it("refuses cross-account grants and grants after either required membership disappears", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const { source, host, first, second } = await sameAccountFixture(db);
      const foreign = await scaffoldTask(db, {
        taskNumber: 1203,
        taskSlug: "foreign-account-host",
        withWorker: false,
      });
      await db.insert(members).values({
        id: ulid(),
        organizationId: foreign.accountId,
        userId: source.userId,
        role: "member",
        createdAt: new Date(),
      });
      await expect(
        grantDocumentAttachmentAsHuman(
          db,
          { projectId: source.projectId, userId: source.userId },
          {
            documentId: first.id,
            taskId: foreign.taskId,
            revisionId: first.revision.id,
            role: "reference",
            agentAccess: "read",
          },
        ),
      ).rejects.toThrow("document not found");

      await db.delete(members).where(eq(members.id, source.membershipId));
      await expect(
        grantDocumentAttachmentAsHuman(
          db,
          { projectId: source.projectId, userId: source.userId },
          {
            documentId: second.id,
            taskId: host.taskId,
            revisionId: second.revision.id,
            role: "dependency",
            agentAccess: "edit",
          },
        ),
      ).rejects.toThrow(/document not found|attachment task not found/i);
      expect(await db.select().from(taskAttachments)).toEqual([]);
    });

    it("lists attachable documents only inside the task account and refuses non-members", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const { source, host, first, second } = await sameAccountFixture(db);
      const foreign = await scaffoldTask(db, {
        taskNumber: 1204,
        taskSlug: "foreign-visible-doc",
        withWorker: false,
      });
      const foreignDoc = await createDocumentAsHuman(
        db,
        { projectId: foreign.projectId, userId: foreign.userId },
        {
          placement: "library",
          title: "Must stay foreign",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "secret",
          rationale: "Create an account isolation fixture.",
        },
      );

      const listed = await listAttachableDocuments(db, {
        userId: source.userId,
        taskId: host.taskId,
      });
      expect(listed.map((document) => document.documentId).sort()).toEqual(
        [first.id, second.id].sort(),
      );
      expect(listed.map((document) => document.documentId)).not.toContain(foreignDoc.id);
      const beforeSearch = await db.select().from(taskAttachments);
      const preTaskListed = await listAttachableDocuments(db, {
        userId: source.userId,
        projectId: host.projectId,
        query: "source",
      });
      expect(preTaskListed.map((document) => document.documentId).sort()).toEqual(
        [first.id, second.id].sort(),
      );
      expect(preTaskListed.every((document) => document.attachmentId === null)).toBe(true);
      expect(await db.select().from(taskAttachments)).toEqual(beforeSearch);
      await expect(
        listAttachableDocuments(db, { userId: foreign.userId, taskId: host.taskId }),
      ).rejects.toThrow(/attachment task not found/i);
      await expect(
        listAttachableDocuments(db, { userId: foreign.userId, projectId: host.projectId }),
      ).rejects.toThrow(/attachment project not found/i);
      await expect(
        listTaskDocumentAttachments(db, { userId: foreign.userId, taskId: host.taskId }),
      ).rejects.toThrow(/attachment task not found/i);

      await db.delete(members).where(eq(members.id, source.membershipId));
      await expect(
        listAttachableDocuments(db, { userId: source.userId, projectId: host.projectId }),
      ).rejects.toThrow(/attachment project not found/i);
    });

    it("protects manager-task discovery and rejects a deleting host", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const { host, first, second } = await sameAccountFixture(db);
      await db.update(tasks).set({ kind: "manager" }).where(eq(tasks.id, host.taskId));
      const peerId = await createParticipationPeer(db, host.accountId);
      await expect(
        listAttachableDocuments(db, { userId: peerId, taskId: host.taskId }),
      ).rejects.toThrow("attachment task not found");
      const input = { userId: host.userId, taskId: host.taskId };
      const listed = await listAttachableDocuments(db, input);
      expect(listed.map(({ documentId }) => documentId).sort()).toEqual(
        [first.id, second.id].sort(),
      );
      await db
        .update(projects)
        .set({ canvasDeletionStartedAt: new Date() })
        .where(eq(projects.id, host.projectId));
      await expect(listAttachableDocuments(db, input)).rejects.toThrow("attachment task not found");
      await expect(
        listAttachableDocuments(db, { userId: host.userId, projectId: host.projectId }),
      ).rejects.toThrow("attachment project not found");
    });

    it("keeps an attached approved revision readable when its live provider cannot reconcile", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const { source, host, first } = await sameAccountFixture(db);
      const runtimeId = `queue_${ulid()}`;
      const integrationId = `integration_${ulid()}`;
      const projectIntegrationId = `project_integration_${ulid()}`;
      const entityId = `entity_${ulid()}`;
      const bindingId = `binding_${ulid()}`;
      const observationId = `observation_${ulid()}`;
      await createTestRuntime(db, {
        id: runtimeId,
        accountId: source.accountId,
        name: "Unsupported document provider",
      });
      await db.insert(accountIntegrations).values({
        id: integrationId,
        accountId: source.accountId,
        provider: "mcp",
        mcpTransport: "http",
        displayName: "Unsupported live document provider",
        alias: `unsupported-${ulid().toLowerCase()}`,
        url: "https://unsupported.example.test/mcp",
        authType: "bearer",

        createdBy: source.userId,
      });
      await seedMcpSecrets(db, {
        accountId: source.accountId,
        integrationId: integrationId,
        bearerToken: "test-token",
      });
      await db.insert(projectIntegrations).values({
        id: projectIntegrationId,
        accountId: source.accountId,
        projectId: source.projectId,
        accountIntegrationId: integrationId,
        runtimeId,
        workflowId: source.workflowId,
        createdBy: source.userId,
      });
      await seedProviderDocumentBinding(db, {
        integration: {
          id: integrationId,
          accountId: source.accountId,
          provider: "mcp",
          displayName: "Unsupported live document provider",
        },
        projectId: source.projectId,
        projectIntegrationId,
        documentId: first.id,
        externalId: "retained-approved-revision",
        entity: { id: entityId, cachedDisplayName: first.title },
        binding: {
          id: bindingId,
          creationProvenance: "attachment_test",
          createdByUserId: source.userId,
        },
      });
      await db.insert(documentObservations).values({
        id: observationId,
        projectId: source.projectId,
        number: 90_001,
        bindingId,
        documentId: first.id,
        documentRevisionId: first.revision.id,
        providerRevisionToken: "retained-revision-1",
        cause: "provider_import",
        observedAt: new Date(),
        verifiedCurrentAt: new Date(),
        availability: "available",
      });
      await db
        .update(documentBindings)
        .set({ currentObservationId: observationId })
        .where(eq(documentBindings.id, bindingId));

      const granted = await grantDocumentAttachmentAsHuman(
        db,
        { projectId: source.projectId, userId: source.userId },
        {
          documentId: first.id,
          taskId: host.taskId,
          revisionId: first.revision.id,
          role: "dependency",
          agentAccess: "read",
        },
      );
      const session = buildMcpSession(host, "coordinator", {
        source: "client_mcp",
        taskDeliveryCode: "not_required",
      });

      await expect(resolveMcpDocumentRead(db, session, first.resultRef)).resolves.toMatchObject({
        ref: first.resultRef,
        body: first.body,
        source: { backing: "provider" },
      });
      await expect(resolveMcpDocumentRead(db, session, first.wire)).rejects.toThrow(
        /mcp-backed document does not support live reads/i,
      );
      const [stored] = await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.id, granted.attachment.id));
      expect(stored?.consumedRevisionId).toBe(first.revision.id);
      expect(
        await db
          .select()
          .from(events)
          .where(
            and(
              eq(events.taskId, host.taskId),
              eq(events.eventType, "TaskDocumentAttachmentChanged"),
            ),
          ),
      ).toHaveLength(1);
    });
  });
});

describe("document-proposals", () => {
  function command(
    session: ReturnType<typeof buildMcpSession>,
    tool: "create_document" | "update_document",
    index: number,
  ) {
    return documentProposalMutationCommand(session, tool, index);
  }

  describe("document proposal persistence", () => {
    let cleanup: (() => Promise<void>) | undefined;

    afterEach(async () => cleanup?.());

    it("matches the runtime semantic request fingerprint", () => {
      expect(
        hashDocumentMutationRequest("update_document", {
          ref: "unc://p/document/1-1",
          rationale: "why",
          body: "x",
        }),
      ).toBe("377358644b9b353fa2f141efd6a62dea88f7e6c671e8ba9cc7ee98396d92dcde");
    });

    it("uses verified private identity and retains ordinary MCP identity", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const scaffold = await scaffoldTask(db, {
        taskNumber: 2200,
        taskSlug: "proposal-command-identity",
      });
      const session = buildMcpSession(scaffold, "coordinator");
      expect(command(session, "create_document", 1).commandId).toMatch(/^mcp:create_document:/);

      const privateId = parseDocumentInvocationCallId("doc:00000000-0000-4000-8000-000000000001");
      if (privateId === null) throw new Error("private invocation fixture is invalid");
      const privateSession = {
        ...session,
        invocationScope: {
          ...session.invocationScope,
          runtimeCallId: `doc:${privateId}`,
          verifiedDocumentInvocationId: privateId,
        },
      };
      expect(command(privateSession, "create_document", 2).commandId).toBe(privateId);
      expect(command(privateSession, "update_document", 3).commandId).toBe(privateId);
    });

    it("reserves a hidden document identity and records one immutable create proposal", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const scaffold = await scaffoldTask(db, {
        taskNumber: 2201,
        taskSlug: "proposal-reservation",
        taskTitle: "Proposal reservation",
      });
      const session = buildMcpSession(scaffold, "coordinator");
      const input = {
        title: "Deployment guide",
        kind: "general",
        body: "# Deploy\r\n\r\nShip it.  \r\n",
        rationale: "  Draft the deployment guide.  ",
      };
      const createCommand = command(session, "create_document", 1);

      const result = await createDocumentProposal(db, session, input, createCommand);
      const parsed = parseDocumentTaskRefSource(result.result_ref);
      expect(parsed).toMatchObject({
        kind: "documentProposal",
        projectSlug: scaffold.projectSlug,
        proposal: 1,
        baseRevision: null,
      });
      if (parsed?.kind !== "documentProposal") throw new Error("proposal ref missing");

      const [document] = await db
        .select()
        .from(documents)
        .where(
          and(
            eq(documents.projectId, scaffold.projectId),
            eq(documents.seq, parsed.documentSequence),
          ),
        );
      expect(document).toMatchObject({
        state: "reserved",
        placement: "task",
        taskId: scaffold.taskId,
        sourceTaskId: scaffold.taskId,
        sourceTaskNumber: scaffold.taskNumber,
        sourceTaskTitle: scaffold.taskTitle,
        currentRevisionId: null,
        kind: null,
        title: null,
        body: null,
        version: null,
        createdByAgentId: scaffold.coordinator.id,
        updatedByAgentId: scaffold.coordinator.id,
      });
      if (!document) throw new Error("reserved document missing");

      const [proposal] = await db
        .select()
        .from(documentProposals)
        .where(eq(documentProposals.documentId, document.id));
      expect(proposal).toMatchObject({
        accountId: scaffold.accountId,
        documentProjectId: scaffold.projectId,
        number: 1,
        taskProjectId: scaffold.projectId,
        taskId: scaffold.taskId,
        taskCycle: 1,
        baseRevisionId: null,
        parentProposalId: null,
        title: input.title,
        kind: "general",
        canonicalMarkdown: "# Deploy\n\nShip it.",
        rationale: "Draft the deployment guide.",
        createdByAgentId: scaffold.coordinator.id,
        createdByAgentWireName: "coordinator",
        state: "pending",
      });
      expect(proposal?.rootProposalId).toBe(proposal?.id);
      expect(proposal?.contentHash).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect((await mcpListDocuments(db, session, {})).documents).toEqual([]);

      const [outcome] = await db
        .select({ payload: events.payload })
        .from(events)
        .where(eq(events.dedupeKey, `document-mutation:${createCommand.commandId}`));
      expect(outcome?.payload).toEqual({
        type: "DocumentMutationOutcome",
        commandId: createCommand.commandId,
        requestHash: hashDocumentMutationRequest("create_document", input),
        operation: "create",
        resultRef: result.result_ref,
      });
    });

    it("infers committed ancestry and inherits complete proposal snapshots", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const scaffold = await scaffoldTask(db, {
        taskNumber: 2202,
        taskSlug: "proposal-ancestry",
      });
      const session = buildMcpSession(scaffold, "coordinator");
      const human = { projectId: scaffold.projectId, userId: scaffold.userId };
      const approved = await createDocumentAsHuman(db, human, {
        placement: "task",
        taskId: scaffold.taskId,
        title: "Approved title",
        kind: "general",
        body: "Approved body.",
        rationale: "Create the approved base.",
      });
      const approvedRef = parseUncRef(approved.wire);
      if (approvedRef?.kind !== "document") throw new Error("approved document ref missing");

      const first = await updateDocumentProposal(
        db,
        session,
        {
          ref: approved.resultRef,
          title: "Proposed title",
          body: "Proposed body.",
          rationale: "Propose title and body.",
        },
        command(session, "update_document", 2),
      );
      const second = await updateDocumentProposal(
        db,
        session,
        {
          ref: first.result_ref,
          kind: "general",
          rationale: "Keep the parent snapshot and classify it.",
        },
        command(session, "update_document", 3),
      );
      const identical = await updateDocumentProposal(
        db,
        session,
        {
          ref: second.result_ref,
          rationale: "Record a separate, identical proposal.",
        },
        command(session, "update_document", 4),
      );

      const proposals = await db
        .select()
        .from(documentProposals)
        .where(eq(documentProposals.documentId, approved.id))
        .orderBy(asc(documentProposals.number));
      expect(proposals).toHaveLength(3);
      const [root, child, leaf] = proposals;
      if (!root || !child || !leaf) throw new Error("proposal lineage missing");
      expect(root).toMatchObject({
        number: 1,
        baseRevisionId: approved.revision.id,
        parentProposalId: null,
        rootProposalId: root.id,
        title: "Proposed title",
        kind: "general",
        canonicalMarkdown: "Proposed body.",
      });
      expect(child).toMatchObject({
        number: 2,
        baseRevisionId: approved.revision.id,
        parentProposalId: root.id,
        rootProposalId: root.id,
        title: root.title,
        kind: root.kind,
        canonicalMarkdown: root.canonicalMarkdown,
      });
      expect(leaf).toMatchObject({
        number: 3,
        baseRevisionId: approved.revision.id,
        parentProposalId: child.id,
        rootProposalId: root.id,
        title: child.title,
        kind: child.kind,
        canonicalMarkdown: child.canonicalMarkdown,
        contentHash: child.contentHash,
      });
      expect(first.result_ref).toBe(
        formatDocumentProposalRef(
          scaffold.projectSlug,
          approvedRef.documentSequence,
          1,
          approved.revision.version,
        ),
      );
      expect(second.result_ref).toBe(
        formatDocumentProposalRef(
          scaffold.projectSlug,
          approvedRef.documentSequence,
          2,
          approved.revision.version,
        ),
      );
      expect(identical.result_ref).toBe(
        formatDocumentProposalRef(
          scaffold.projectSlug,
          approvedRef.documentSequence,
          3,
          approved.revision.version,
        ),
      );

      // Proposals pin the document: the authority projection reads them through
      // its tagged pin query alongside the other retention reasons.
      const [documentRow] = await db.select().from(documents).where(eq(documents.id, approved.id));
      if (!documentRow) throw new Error("approved document row missing");
      const projection = (await loadDocumentAuthorityProjections(db, [documentRow])).get(
        approved.id,
      );
      expect(projection?.retention.pinned).toBe(true);
      expect(projection?.retention.reasons).toContain("proposal");
    });

    it("rejects malformed, bare, cross-document, and revoked update refs without a write", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const scaffold = await scaffoldTask(db, {
        taskNumber: 2203,
        taskSlug: "proposal-refusals",
      });
      const session = buildMcpSession(scaffold, "coordinator");
      const human = { projectId: scaffold.projectId, userId: scaffold.userId };
      const first = await createDocumentAsHuman(db, human, {
        placement: "library",
        title: "First library document",
        kind: "general",
        body: "First.",
        rationale: "Create the first library document.",
      });
      const second = await createDocumentAsHuman(db, human, {
        placement: "library",
        title: "Second library document",
        kind: "general",
        body: "Second.",
        rationale: "Create the second library document.",
      });
      const secondRef = parseUncRef(second.wire);
      if (secondRef?.kind !== "document") throw new Error("second document ref missing");
      const firstRef = parseUncRef(first.wire);
      if (firstRef?.kind !== "document") throw new Error("first document ref missing");
      await attachDocumentAsHuman(db, human, {
        documentId: first.id,
        taskId: scaffold.taskId,
        revisionId: first.revision.id,
        role: "reference",
        agentAccess: "edit",
      });
      await attachDocumentAsHuman(db, human, {
        documentId: second.id,
        taskId: scaffold.taskId,
        revisionId: second.revision.id,
        role: "reference",
        agentAccess: "edit",
      });

      await expect(
        updateDocumentProposal(
          db,
          session,
          { ref: "not-a-ref", rationale: "Malformed." },
          command(session, "update_document", 5),
        ),
      ).rejects.toThrow(/exact document revision or document proposal ref/i);
      await expect(
        updateDocumentProposal(
          db,
          session,
          {
            ref: `unc://${scaffold.projectSlug}/document/${String(firstRef.documentSequence)}`,
            rationale: "Bare ref.",
          },
          command(session, "update_document", 6),
        ),
      ).rejects.toThrow(/exact document revision or document proposal ref/i);

      const root = await updateDocumentProposal(
        db,
        session,
        { ref: first.resultRef, rationale: "Create a valid root proposal." },
        command(session, "update_document", 7),
      );
      const child = await updateDocumentProposal(
        db,
        session,
        { ref: root.result_ref, rationale: "Create proposal two." },
        command(session, "update_document", 8),
      );
      const childParsed = parseDocumentTaskRefSource(child.result_ref);
      if (childParsed?.kind !== "documentProposal") throw new Error("child proposal ref missing");
      const crossDocumentRef = formatDocumentProposalRef(
        scaffold.projectSlug,
        secondRef.documentSequence,
        childParsed.proposal,
        childParsed.baseRevision,
      );
      expect(parseDocumentTaskRefSource(crossDocumentRef)).not.toBeNull();
      await expect(
        updateDocumentProposal(
          db,
          session,
          { ref: crossDocumentRef, rationale: "Forge a cross-document parent." },
          command(session, "update_document", 9),
        ),
      ).rejects.toThrow(/proposal not found/i);

      await detachDocumentAsHuman(db, human, {
        documentId: first.id,
        taskId: scaffold.taskId,
      });
      await expect(
        updateDocumentProposal(
          db,
          session,
          {
            ref: first.resultRef,
            rationale: "Try after revoke.",
          },
          command(session, "update_document", 10),
        ),
      ).rejects.toThrow(/active edit grant/i);

      expect(
        await db.select().from(documentProposals).where(eq(documentProposals.documentId, first.id)),
      ).toHaveLength(2);
      expect(
        await db
          .select()
          .from(documentProposals)
          .where(eq(documentProposals.documentId, second.id)),
      ).toEqual([]);
    });

    it("replays one command exactly, conflicts on changed arguments, and does not disclose after revoke", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const scaffold = await scaffoldTask(db, {
        taskNumber: 2204,
        taskSlug: "proposal-replay",
      });
      const session = buildMcpSession(scaffold, "coordinator");
      const target = await scaffoldTask(db, {
        accountId: scaffold.accountId,
        userId: scaffold.userId,
        taskNumber: 3204,
        taskSlug: "proposal-replay-target",
      });
      const targetHuman = { projectId: target.projectId, userId: scaffold.userId };
      const library = await createDocumentAsHuman(db, targetHuman, {
        placement: "library",
        title: "Replay target",
        kind: "general",
        body: "Approved.",
        rationale: "Create a replay target.",
      });
      await attachDocumentAsHuman(db, targetHuman, {
        documentId: library.id,
        taskId: scaffold.taskId,
        revisionId: library.revision.id,
        role: "dependency",
        agentAccess: "edit",
      });
      const input = {
        ref: library.resultRef,
        body: "Proposed.",
        rationale: "Propose one change.",
      };
      const replayCommand = command(session, "update_document", 11);

      const first = await updateDocumentProposal(db, session, input, replayCommand);
      const replay = await updateDocumentProposal(db, session, input, replayCommand);
      expect(replay).toEqual(first);
      expect(
        await db
          .select()
          .from(documentProposals)
          .where(eq(documentProposals.documentId, library.id)),
      ).toHaveLength(1);
      await expect(
        updateDocumentProposal(
          db,
          session,
          { ...input, body: "Changed under the same command." },
          replayCommand,
        ),
      ).rejects.toThrow(/already used with different arguments/i);

      await detachDocumentAsHuman(db, targetHuman, {
        documentId: library.id,
        taskId: scaffold.taskId,
      });
      const [revoked] = await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.documentId, library.id));
      expect(revoked?.revokedAt).toBeInstanceOf(Date);
      await expect(updateDocumentProposal(db, session, input, replayCommand)).rejects.toThrow(
        /unavailable/i,
      );
      expect(
        await db
          .select()
          .from(documentProposals)
          .where(eq(documentProposals.documentId, library.id)),
      ).toHaveLength(1);
    });
  });
});
