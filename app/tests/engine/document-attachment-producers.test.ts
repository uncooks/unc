import { createTestRuntime } from "../helpers/runtime-fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { seedMcpSecrets } from "../helpers/secrets";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import {
  accountIntegrations,
  documentProposals,
  events,
  members,
  projectIntegrations,
  taskDocumentAttachments,
} from "@/server/db/schema";
import {
  advanceTaskDocumentAttachmentsForFollowupInTransaction,
  copyActiveTaskDocumentAttachmentsInTransaction,
  prepareTaskDocumentAttachmentCloneInTransaction,
  prepareTaskDocumentAttachmentsForFollowup,
} from "@/server/engine/document-attachment-producers";
import {
  grantDocumentAttachmentAsHuman,
  revokeDocumentAttachmentAsHuman,
} from "@/server/engine/document-attachments";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";
import { pullEditableSlackCanvas } from "@/server/integrations/slack/canvas-round-trip-service";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedSlackIntegration } from "../helpers/slack";
import { seedProviderDocumentBinding, type ProviderScopeFixtureInput } from "../helpers/provider";

vi.mock("@/server/integrations/slack/canvas-round-trip-service", () => ({
  pullEditableSlackCanvas: vi.fn(),
}));

const pullCanvas = vi.mocked(pullEditableSlackCanvas);

const providerRefusalCases: readonly [label: string, provider: "slack" | "mcp", arm: () => void][] =
  [
    ["failed", "slack", () => pullCanvas.mockRejectedValue(new Error("provider unavailable"))],
    ["busy", "slack", () => pullCanvas.mockResolvedValue({ kind: "busy" })],
    ["unsupported", "mcp", () => undefined],
  ];

interface ProducerFixture {
  source: ScaffoldResult;
  host: ScaffoldResult;
  document: Awaited<ReturnType<typeof createDocumentAsHuman>>;
  current: Awaited<ReturnType<typeof saveDocumentAsHuman>>;
  attachmentId: string;
}

async function cloneTarget(db: TestDb, host: ScaffoldResult, number: number, slug: string) {
  const taskId = ulid();
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      id: taskId,
      projectId: host.projectId,
      workflowId: host.workflowId,
      number,
      slug,
      title: slug,
      content: "",
      createdBy: host.userId,
      deliveryCode: "required",
      resultRequirement: "required",
    }),
    commandId: `test:clone-target:${taskId}`,
    ingress: "browser",
    receipt: { scope: "project", scopeId: host.projectId },
  });
  return { taskId, projectId: host.projectId };
}

async function producerFixture(db: TestDb): Promise<ProducerFixture> {
  const source = await scaffoldTask(db, {
    taskNumber: 1401,
    taskSlug: "producer-source",
    withWorker: false,
  });
  const host = await scaffoldTask(db, {
    accountId: source.accountId,
    userId: source.userId,
    taskNumber: 1402,
    taskSlug: "producer-host",
    withWorker: false,
  });
  const actor = { projectId: source.projectId, userId: source.userId };
  const document = await createDocumentAsHuman(db, actor, {
    placement: "library",
    title: "Producer document",
    kind: GENERAL_DOCUMENT_KIND_NAME,
    body: "# Revision one",
    rationale: "Create the producer fixture.",
  });
  const granted = await grantDocumentAttachmentAsHuman(db, actor, {
    taskId: host.taskId,
    documentId: document.id,
    revisionId: document.revision.id,
    role: "dependency",
    agentAccess: "edit",
  });
  const current = await saveDocumentAsHuman(db, actor, {
    documentId: document.id,
    version: document.version,
    title: document.title,
    kind: document.kind,
    body: "# Revision two",
    rationale: "Move the approved revision without refreshing the grant.",
  });
  return { source, host, document, current, attachmentId: granted.attachment.id };
}

async function bindProvider(
  db: TestDb,
  fixture: ProducerFixture,
  provider: "slack" | "mcp",
): Promise<void> {
  let accountIntegrationId: string;
  let projectIntegrationId: string;
  let integrationForScope: ProviderScopeFixtureInput;
  if (provider === "slack") {
    const slack = await seedSlackIntegration(db, fixture.source);
    accountIntegrationId = slack.integration.id;
    projectIntegrationId = slack.binding.id;
    integrationForScope = slack.integration;
  } else {
    const runtimeId = `queue_${ulid()}`;
    accountIntegrationId = `integration_${ulid()}`;
    projectIntegrationId = `project_integration_${ulid()}`;
    await createTestRuntime(db, {
      id: runtimeId,
      accountId: fixture.source.accountId,
      name: "Unsupported provider queue",
    });
    await db.insert(accountIntegrations).values({
      id: accountIntegrationId,
      accountId: fixture.source.accountId,
      provider: "mcp",
      mcpTransport: "http",
      displayName: "Unsupported provider",
      alias: `unsupported-${ulid().toLowerCase()}`,
      url: "https://unsupported.example.test/mcp",
      authType: "bearer",

      createdBy: fixture.source.userId,
    });
    await seedMcpSecrets(db, {
      accountId: fixture.source.accountId,
      integrationId: accountIntegrationId,
      bearerToken: "test-token",
    });
    await db.insert(projectIntegrations).values({
      id: projectIntegrationId,
      accountId: fixture.source.accountId,
      projectId: fixture.source.projectId,
      accountIntegrationId,
      runtimeId,
      workflowId: fixture.source.workflowId,
      createdBy: fixture.source.userId,
    });
    integrationForScope = {
      id: accountIntegrationId,
      accountId: fixture.source.accountId,
      provider: "mcp",
      displayName: "Unsupported provider",
    };
  }
  await seedProviderDocumentBinding(db, {
    integration: integrationForScope,
    projectId: fixture.source.projectId,
    projectIntegrationId,
    documentId: fixture.document.id,
    externalId: `provider-document-${ulid()}`,
    entity: { id: `entity_${ulid()}` },
    binding: {
      id: `binding_${ulid()}`,
      creationProvenance: "producer_test",
      createdByUserId: fixture.source.userId,
    },
  });
}

beforeEach(() => {
  pullCanvas.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("task document attachment producers", () => {
  it.each(["interactive_duplicate"] as const)(
    "%s copies only active grants with frozen consumption and provenance",
    async (source) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await producerFixture(db);
        const revokedDocument = await createDocumentAsHuman(
          db,
          { projectId: fixture.source.projectId, userId: fixture.source.userId },
          {
            placement: "library",
            title: "Revoked document",
            kind: GENERAL_DOCUMENT_KIND_NAME,
            body: "# Revoked",
            rationale: "Create a revoked producer fixture.",
          },
        );
        await grantDocumentAttachmentAsHuman(
          db,
          { projectId: fixture.source.projectId, userId: fixture.source.userId },
          {
            taskId: fixture.host.taskId,
            documentId: revokedDocument.id,
            revisionId: revokedDocument.revision.id,
            role: "reference",
            agentAccess: "read",
          },
        );
        await revokeDocumentAttachmentAsHuman(
          db,
          { projectId: fixture.source.projectId, userId: fixture.source.userId },
          { taskId: fixture.host.taskId, documentId: revokedDocument.id },
        );
        const target = await cloneTarget(db, fixture.host, 1403, `${source}-target`);

        const result = await db.transaction(async (tx) => {
          await prepareTaskDocumentAttachmentCloneInTransaction(tx, {
            sourceTaskId: fixture.host.taskId,
            requestingUserId: fixture.source.userId,
          });
          return copyActiveTaskDocumentAttachmentsInTransaction(tx, {
            sourceTaskId: fixture.host.taskId,
            targetTaskId: target.taskId,
            requestingUserId: fixture.source.userId,
            source,
          });
        });

        expect(result.attachments).toHaveLength(1);
        const copied = result.attachments[0];
        expect(copied).toMatchObject({
          accountId: fixture.source.accountId,
          documentProjectId: fixture.source.projectId,
          documentId: fixture.document.id,
          taskProjectId: target.projectId,
          taskId: target.taskId,
          consumedRevisionId: fixture.document.revision.id,
          firstConsumedRevisionId: fixture.document.revision.id,
          role: "dependency",
          agentAccess: "edit",
          grantedByUserId: fixture.source.userId,
          grantedByAgentId: null,
          revokedAt: null,
        });
        expect(copied?.id).not.toBe(fixture.attachmentId);
        expect(result.notices).toHaveLength(1);
        expect(result.notices[0]?.notificationId).toMatch(/^document-attachment:/);
        expect(result.notices[0]).toMatchObject({
          taskId: target.taskId,
          attachmentId: copied?.id,
          documentProjectId: fixture.source.projectId,
          documentId: fixture.document.id,
          operation: "grant",
          previousRevisionRef: null,
          nextRevisionRef: fixture.document.resultRef,
        });

        const targetRows = await db
          .select()
          .from(taskDocumentAttachments)
          .where(eq(taskDocumentAttachments.taskId, target.taskId));
        expect(targetRows).toHaveLength(1);
        const targetEvents = await db
          .select({ source: events.source, payload: events.payload })
          .from(events)
          .where(
            and(
              eq(events.taskId, target.taskId),
              eq(events.eventType, "TaskDocumentAttachmentChanged"),
            ),
          );
        expect(targetEvents).toEqual([
          {
            source: "user",
            payload: {
              type: "TaskDocumentAttachmentChanged",
              operation: "grant",
              attachmentId: copied?.id,
              documentId: fixture.document.id,
              previousRevisionRef: null,
              nextRevisionRef: fixture.document.resultRef,
              actor: { kind: "user", id: fixture.source.userId },
              source,
            },
          },
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("sets a clone's first consumed revision to the source's advanced consumption", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await producerFixture(db);
      await db.transaction((tx) =>
        advanceTaskDocumentAttachmentsForFollowupInTransaction(tx, {
          taskId: fixture.host.taskId,
          requestingUserId: fixture.source.userId,
          eventActor: { kind: "user", id: fixture.source.userId },
          prepared: { providerReadyDocumentIds: [] },
        }),
      );
      const target = await cloneTarget(db, fixture.host, 1410, "advanced-clone-target");
      const copied = await db.transaction(async (tx) => {
        await prepareTaskDocumentAttachmentCloneInTransaction(tx, {
          sourceTaskId: fixture.host.taskId,
          requestingUserId: fixture.source.userId,
        });
        return copyActiveTaskDocumentAttachmentsInTransaction(tx, {
          sourceTaskId: fixture.host.taskId,
          targetTaskId: target.taskId,
          requestingUserId: fixture.source.userId,
          source: "interactive_duplicate",
        });
      });
      expect(copied.attachments[0]).toMatchObject({
        consumedRevisionId: fixture.current.revision.id,
        firstConsumedRevisionId: fixture.current.revision.id,
      });
      const [source] = await db
        .select()
        .from(taskDocumentAttachments)
        .where(eq(taskDocumentAttachments.id, fixture.attachmentId));
      expect(source?.firstConsumedRevisionId).toBe(fixture.document.revision.id);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a cross-account target and a requester whose current membership is gone", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await producerFixture(db);
      const foreign = await scaffoldTask(db, {
        taskNumber: 1410,
        taskSlug: "foreign-target",
        withWorker: false,
      });
      await expect(
        db.transaction((tx) =>
          copyActiveTaskDocumentAttachmentsInTransaction(tx, {
            sourceTaskId: fixture.host.taskId,
            targetTaskId: foreign.taskId,
            requestingUserId: fixture.source.userId,
            source: "interactive_duplicate",
          }),
        ),
      ).rejects.toThrow(/same account/i);

      const target = await scaffoldTask(db, {
        accountId: fixture.source.accountId,
        userId: fixture.source.userId,
        taskNumber: 1411,
        taskSlug: "missing-member-target",
        withWorker: false,
      });
      await db
        .delete(members)
        .where(
          and(
            eq(members.organizationId, fixture.source.accountId),
            eq(members.userId, fixture.source.userId),
          ),
        );
      await expect(
        db.transaction((tx) =>
          copyActiveTaskDocumentAttachmentsInTransaction(tx, {
            sourceTaskId: fixture.host.taskId,
            targetTaskId: target.taskId,
            requestingUserId: fixture.source.userId,
            source: "interactive_duplicate",
          }),
        ),
      ).rejects.toThrow(/not authorized/i);
      expect(
        await db
          .select()
          .from(taskDocumentAttachments)
          .where(eq(taskDocumentAttachments.taskId, target.taskId)),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("advances an active native grant to the approved current revision and ignores a pending proposal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await producerFixture(db);
      const proposalId = `proposal_${ulid()}`;
      await db.insert(documentProposals).values({
        id: proposalId,
        accountId: fixture.source.accountId,
        documentProjectId: fixture.source.projectId,
        documentId: fixture.document.id,
        number: 1,
        taskProjectId: fixture.host.projectId,
        taskId: fixture.host.taskId,
        taskCycle: 1,
        baseRevisionId: fixture.current.revision.id,
        rootProposalId: proposalId,
        title: "Unapproved title",
        kind: fixture.current.kind,
        canonicalMarkdown: "# Pending proposal",
        contentHash: "pending-proposal-hash",
        rationale: "This must not become attachment consumption.",
        createdByAgentId: fixture.host.coordinator.id,
        createdByAgentWireName: fixture.host.coordinator.wireName,
      });

      const result = await db.transaction((tx) =>
        advanceTaskDocumentAttachmentsForFollowupInTransaction(tx, {
          taskId: fixture.host.taskId,
          requestingUserId: fixture.source.userId,
          eventActor: { kind: "user", id: fixture.source.userId },
          prepared: { providerReadyDocumentIds: [] },
        }),
      );

      expect(result.attachments).toHaveLength(1);
      expect(result.attachments[0]?.consumedRevisionId).toBe(fixture.current.revision.id);
      expect(result.attachments[0]?.firstConsumedRevisionId).toBe(fixture.document.revision.id);
      expect(result.notices).toEqual([
        expect.objectContaining({
          taskId: fixture.host.taskId,
          attachmentId: fixture.attachmentId,
          operation: "advance",
          previousRevisionRef: fixture.document.resultRef,
          nextRevisionRef: fixture.current.resultRef,
        }),
      ]);
      const attachmentEvents = await db
        .select({ payload: events.payload })
        .from(events)
        .where(
          and(
            eq(events.taskId, fixture.host.taskId),
            eq(events.eventType, "TaskDocumentAttachmentChanged"),
          ),
        )
        .orderBy(asc(events.id));
      expect(attachmentEvents.at(-1)?.payload).toMatchObject({
        type: "TaskDocumentAttachmentChanged",
        operation: "advance",
        attachmentId: fixture.attachmentId,
        previousRevisionRef: fixture.document.resultRef,
        nextRevisionRef: fixture.current.resultRef,
        source: "successful_followup",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reconciles a supported provider before allowing the latest approved revision", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await producerFixture(db);
      await bindProvider(db, fixture, "slack");
      pullCanvas.mockResolvedValue({
        kind: "unchanged",
        documentRevisionId: fixture.current.revision.id,
        observationId: "test-observation",
        semanticChanged: false,
      });

      const prepared = await prepareTaskDocumentAttachmentsForFollowup(db, {
        taskId: fixture.host.taskId,
        providerActor: { kind: "user", userId: fixture.source.userId },
      });
      expect(pullCanvas).toHaveBeenCalledWith(db, {
        projectId: fixture.source.projectId,
        documentId: fixture.document.id,
        actor: { kind: "user", userId: fixture.source.userId },
        force: true,
      });
      expect(prepared.providerReadyDocumentIds).toEqual([fixture.document.id]);

      await db.transaction((tx) =>
        advanceTaskDocumentAttachmentsForFollowupInTransaction(tx, {
          taskId: fixture.host.taskId,
          requestingUserId: fixture.source.userId,
          eventActor: { kind: "user", id: fixture.source.userId },
          prepared,
        }),
      );
      const [attachment] = await db
        .select()
        .from(taskDocumentAttachments)
        .where(eq(taskDocumentAttachments.id, fixture.attachmentId));
      expect(attachment?.consumedRevisionId).toBe(fixture.current.revision.id);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(providerRefusalCases)(
    "keeps prior consumption when provider reconciliation is %s",
    async (_, provider, arm) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await producerFixture(db);
        await bindProvider(db, fixture, provider);
        arm();

        const prepared = await prepareTaskDocumentAttachmentsForFollowup(db, {
          taskId: fixture.host.taskId,
          providerActor: { kind: "system" },
        });
        expect(prepared.providerReadyDocumentIds).toEqual([]);
        const result = await db.transaction((tx) =>
          advanceTaskDocumentAttachmentsForFollowupInTransaction(tx, {
            taskId: fixture.host.taskId,
            eventActor: { kind: "agent", id: fixture.host.coordinator.id },
            prepared,
          }),
        );
        expect(result).toEqual({ attachments: [], notices: [] });
        const [attachment] = await db
          .select()
          .from(taskDocumentAttachments)
          .where(eq(taskDocumentAttachments.id, fixture.attachmentId));
        expect(attachment?.consumedRevisionId).toBe(fixture.document.revision.id);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("rechecks current membership and task-owned agent authority before advancing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await producerFixture(db);
      const other = await scaffoldTask(db, {
        accountId: fixture.source.accountId,
        userId: fixture.source.userId,
        taskNumber: 1420,
        taskSlug: "other-agent",
        withWorker: false,
      });
      await expect(
        db.transaction((tx) =>
          advanceTaskDocumentAttachmentsForFollowupInTransaction(tx, {
            taskId: fixture.host.taskId,
            eventActor: { kind: "agent", id: other.coordinator.id },
            prepared: { providerReadyDocumentIds: [] },
          }),
        ),
      ).rejects.toThrow(/agent is not authorized/i);

      await db
        .delete(members)
        .where(
          and(
            eq(members.organizationId, fixture.source.accountId),
            eq(members.userId, fixture.source.userId),
          ),
        );
      await expect(
        db.transaction((tx) =>
          advanceTaskDocumentAttachmentsForFollowupInTransaction(tx, {
            taskId: fixture.host.taskId,
            requestingUserId: fixture.source.userId,
            eventActor: { kind: "user", id: fixture.source.userId },
            prepared: { providerReadyDocumentIds: [] },
          }),
        ),
      ).rejects.toThrow(/not authorized/i);
      const [attachment] = await db
        .select()
        .from(taskDocumentAttachments)
        .where(eq(taskDocumentAttachments.id, fixture.attachmentId));
      expect(attachment?.consumedRevisionId).toBe(fixture.document.revision.id);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
