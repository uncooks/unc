import {
  activeDocumentTaskAttachmentSql,
  type DocumentTaskAttachmentRow,
  asDocumentTaskAttachment,
} from "@/server/db/task-attachment-rows";
import { pullEditableSlackCanvas } from "@/server/integrations/slack/canvas-round-trip-service";
import {
  assertNormalWorkProjectAuthorityHeld,
  lockNormalWorkAccounts,
  lockNormalWorkProjects,
} from "@/server/db/normal-work-authority";
import { hasTaskCreationPublication } from "@/server/task-state/creation-publication";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, asc, eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import { formatDocumentRevisionRef } from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import {
  accountIntegrations,
  agents,
  documentBindings,
  documentRevisions,
  documents,
  members,
  projects,
  taskAttachments,
  tasks,
} from "@/server/db/schema";
import type { DocumentAttachmentNoticeTrigger } from "@/server/engine/document-attachments";
import { insertTaskEventRowIfAbsent } from "@/server/engine/events";
import { requestCanvasSync } from "@/server/integrations/slack/canvas-sync-requests";
import type { ProviderBindingAuthorityActor } from "@/server/integrations/access";
import { providerRegistry, ProviderRegistryError } from "@/server/integrations/provider-registry";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

type AttachmentEventActor = { kind: "user"; id: string } | { kind: "agent"; id: number };

export interface TaskDocumentAttachmentProducerResult {
  attachments: readonly DocumentTaskAttachmentRow[];
  notices: readonly DocumentAttachmentNoticeTrigger[];
}

async function recordProducerAttachmentChange(
  tx: Tx,
  input: {
    taskId: string;
    attachmentId: string;
    documentId: string;
    documentProjectId: string;
    operation: "grant" | "advance";
    previousRevisionRef: string | null;
    nextRevisionRef: string;
    actor: AttachmentEventActor;
    source: string;
  },
): Promise<DocumentAttachmentNoticeTrigger> {
  // The attaching task can become the document's Canvas destination. A plain
  // insert, safe under the rows this writer holds. An advance leaves the
  // candidate tasks, and so the desired access set, unchanged.
  await requestCanvasSync(tx, [
    {
      projectId: input.documentProjectId,
      documentId: input.documentId,
      access: input.operation === "grant",
    },
  ]);
  const endpoint = `${input.previousRevisionRef ?? "null"}->${input.nextRevisionRef}`;
  const event = await insertTaskEventRowIfAbsent(tx, {
    taskId: input.taskId,
    agentId: input.actor.kind === "agent" ? input.actor.id : null,
    eventType: "TaskDocumentAttachmentChanged",
    source: input.actor.kind,
    dedupeKey: `task-document-attachment:${input.attachmentId}:${input.operation}:${endpoint}`,
    payload: {
      type: "TaskDocumentAttachmentChanged",
      operation: input.operation,
      attachmentId: input.attachmentId,
      documentId: input.documentId,
      previousRevisionRef: input.previousRevisionRef,
      nextRevisionRef: input.nextRevisionRef,
      actor: input.actor,
      source: input.source,
    },
  });
  if (!event.inserted) throw new Error("document attachment producer event replay conflict");
  return {
    ...(hasTaskCreationPublication(tx, input.taskId)
      ? { publicationOwner: "creation" as const }
      : {}),
    notificationId: `document-attachment:${event.row.id}`,
    taskId: input.taskId,
    attachmentId: input.attachmentId,
    documentProjectId: input.documentProjectId,
    documentId: input.documentId,
    operation: input.operation,
    previousRevisionRef: input.previousRevisionRef,
    nextRevisionRef: input.nextRevisionRef,
  };
}

/** Copy only live grants, preserving their exact consumed revision and grant provenance. */
export class DocumentAttachmentScopeChangedError extends Error {
  constructor() {
    super("Document attachment preparation changed");
    this.name = "DocumentAttachmentScopeChangedError";
  }
}
const cloneProjectScopes = new WeakMap<Tx, ReadonlySet<string>>();

/** Read-only authorized discovery, before any clone task/counter/document owners. */
export async function prepareTaskDocumentAttachmentCloneInTransaction(
  tx: Tx,
  input: { sourceTaskId: string; requestingUserId: string },
): Promise<void> {
  const [host] = await tx
    .select({ projectId: tasks.projectId, accountId: projects.accountId })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(
      members,
      and(
        eq(members.organizationId, projects.accountId),
        eq(members.userId, input.requestingUserId),
      ),
    )
    .where(eq(tasks.id, input.sourceTaskId))
    .limit(1);
  if (!host) throw new Error("attachment clone is not authorized");
  const rows = await tx
    .select({ projectId: documents.projectId })
    .from(taskAttachments)
    .innerJoin(
      documents,
      and(
        eq(documents.id, taskAttachments.documentId),
        eq(documents.projectId, taskAttachments.sourceProjectId),
      ),
    )
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .where(
      and(
        eq(taskAttachments.taskId, input.sourceTaskId),
        eq(taskAttachments.accountId, host.accountId),
        eq(projects.accountId, host.accountId),
        eq(documents.state, "live"),
        activeDocumentTaskAttachmentSql(taskAttachments),
      ),
    );
  const projectIds = new Set([host.projectId, ...rows.map((row) => row.projectId)]);
  await lockNormalWorkAccounts(tx, { projectIds: [...projectIds] });
  await lockNormalWorkProjects(tx, [...projectIds]);
  cloneProjectScopes.set(tx, projectIds);
}

export async function copyActiveTaskDocumentAttachmentsInTransaction(
  tx: Tx,
  input: {
    sourceTaskId: string;
    targetTaskId: string;
    requestingUserId?: string;
    source: "interactive_duplicate";
  },
): Promise<TaskDocumentAttachmentProducerResult> {
  const taskOwners = await tx
    .select({ task: tasks, accountId: projects.accountId })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(inArray(tasks.id, [input.sourceTaskId, input.targetTaskId]))
    .orderBy(...parentFirstTaskOrder)
    .for(TASK_ROW_LOCK, { of: tasks });
  const sourceOwner = taskOwners.find((row) => row.task.id === input.sourceTaskId);
  const targetOwner = taskOwners.find((row) => row.task.id === input.targetTaskId);
  if (!sourceOwner || !targetOwner) throw new Error("attachment clone task not found");
  if (sourceOwner.accountId !== targetOwner.accountId) {
    throw new Error("attachment clone tasks must belong to the same account");
  }
  if (input.requestingUserId !== undefined) {
    const [member] = await tx
      .select({ id: members.id })
      .from(members)
      .where(
        and(
          eq(members.organizationId, sourceOwner.accountId),
          eq(members.userId, input.requestingUserId),
        ),
      )
      .limit(1)
      .for("share");
    if (!member) throw new Error("attachment clone is not authorized");
  }

  const sourceAttachments = await tx
    .select({
      attachment: taskAttachments,
      documentState: documents.state,
      documentSequence: documents.seq,
      documentAccountId: projects.accountId,
      documentProjectSlug: projects.slug,
      revisionVersion: documentRevisions.version,
    })
    .from(taskAttachments)
    .innerJoin(
      documents,
      and(
        eq(documents.projectId, taskAttachments.sourceProjectId),
        eq(documents.id, taskAttachments.documentId),
      ),
    )
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .innerJoin(
      documentRevisions,
      and(
        eq(documentRevisions.documentId, taskAttachments.documentId),
        eq(documentRevisions.id, taskAttachments.consumedRevisionId),
      ),
    )
    .where(
      and(
        eq(taskAttachments.accountId, sourceOwner.accountId),
        eq(taskAttachments.taskProjectId, sourceOwner.task.projectId),
        eq(taskAttachments.taskId, sourceOwner.task.id),
        activeDocumentTaskAttachmentSql(taskAttachments),
      ),
    )
    .orderBy(asc(taskAttachments.createdAt), asc(taskAttachments.id))
    .for("share", { of: taskAttachments });

  const prepared = cloneProjectScopes.get(tx);
  const currentProjects = [
    sourceOwner.task.projectId,
    targetOwner.task.projectId,
    ...sourceAttachments.map((row) => row.attachment.sourceProjectId),
  ];
  if (!prepared || currentProjects.some((id) => !prepared.has(id)))
    throw new DocumentAttachmentScopeChangedError();
  for (const id of new Set(currentProjects)) await assertNormalWorkProjectAuthorityHeld(tx, id);

  const copied: DocumentTaskAttachmentRow[] = [];
  const notices: DocumentAttachmentNoticeTrigger[] = [];
  for (const raw of sourceAttachments) {
    const row = { ...raw, attachment: asDocumentTaskAttachment(raw.attachment) };
    if (row.documentState !== "live" || row.documentAccountId !== sourceOwner.accountId) {
      throw new Error("attachment clone source is no longer authorized");
    }
    const grantActor: AttachmentEventActor | null =
      row.attachment.grantedByUserId !== null
        ? { kind: "user", id: row.attachment.grantedByUserId }
        : row.attachment.grantedByAgentId !== null
          ? { kind: "agent", id: row.attachment.grantedByAgentId }
          : null;
    if (grantActor === null) throw new Error("attachment clone source has no grant actor");
    const [inserted] = await tx
      .insert(taskAttachments)
      .values({
        id: ulid(),
        accountId: targetOwner.accountId,
        sourceProjectId: row.attachment.documentProjectId,
        kind: "document",
        independent: true,
        documentId: row.attachment.documentId,
        taskProjectId: targetOwner.task.projectId,
        taskId: targetOwner.task.id,
        role: row.attachment.role,
        consumedRevisionId: row.attachment.consumedRevisionId,
        // The copy's first consumed revision is what the new task first sees.
        firstConsumedRevisionId: row.attachment.consumedRevisionId,
        agentAccess: row.attachment.agentAccess,
        grantedByUserId: row.attachment.grantedByUserId,
        grantedByAgentId: row.attachment.grantedByAgentId,
      })
      .returning();
    if (!inserted) throw new Error("failed to copy document attachment");
    const attachment = asDocumentTaskAttachment(inserted);
    copied.push(attachment);
    notices.push(
      await recordProducerAttachmentChange(tx, {
        taskId: targetOwner.task.id,
        attachmentId: attachment.id,
        documentId: attachment.documentId,
        documentProjectId: attachment.documentProjectId,
        operation: "grant",
        previousRevisionRef: null,
        nextRevisionRef: formatDocumentRevisionRef(
          row.documentProjectSlug,
          row.documentSequence,
          row.revisionVersion,
        ),
        actor: grantActor,
        source: input.source,
      }),
    );
  }
  return { attachments: copied, notices };
}

export interface PreparedFollowupAttachmentAdvance {
  providerReadyDocumentIds: readonly string[];
  /** Only pre-existing grants advance; new admission grants retain their pinned revision. */
  documentIds?: readonly string[];
}

/**
 * Reconcile supported provider documents before the follow-up transaction.
 * A failed or unsupported provider read leaves that attachment at its approved
 * consumed revision.
 */
export async function prepareTaskDocumentAttachmentsForFollowup(
  db: AppDb,
  input: { taskId: string; providerActor: ProviderBindingAuthorityActor },
): Promise<PreparedFollowupAttachmentAdvance> {
  const rows = await db
    .select({
      documentId: documents.id,
      documentProjectId: taskAttachments.sourceProjectId,
      bindingId: documentBindings.id,
      provider: accountIntegrations.provider,
    })
    .from(taskAttachments)
    .innerJoin(
      documents,
      and(
        eq(documents.projectId, taskAttachments.sourceProjectId),
        eq(documents.id, taskAttachments.documentId),
        eq(documents.state, "live"),
      ),
    )
    .leftJoin(
      documentBindings,
      and(
        eq(documentBindings.documentId, documents.id),
        eq(documentBindings.projectId, documents.projectId),
        eq(documentBindings.state, "live"),
      ),
    )
    .leftJoin(
      accountIntegrations,
      eq(accountIntegrations.id, documentBindings.accountIntegrationId),
    )
    .where(
      and(
        eq(taskAttachments.taskId, input.taskId),
        activeDocumentTaskAttachmentSql(taskAttachments),
      ),
    )
    .orderBy(asc(taskAttachments.createdAt), asc(taskAttachments.id));

  const ready: string[] = [];
  for (const row of rows) {
    if (row.bindingId === null) continue;
    if (row.provider === null) continue;
    try {
      providerRegistry.require(row.provider, "document_read");
      providerRegistry.require(row.provider, "document_reconcile");
      if (row.provider !== "slack") continue;

      const pulled = await pullEditableSlackCanvas(db, {
        projectId: row.documentProjectId,
        documentId: row.documentId,
        actor: input.providerActor,
        force: true,
      });
      if (
        pulled.kind === "unchanged" ||
        pulled.kind === "identity_changed" ||
        pulled.kind === "content_changed"
      ) {
        ready.push(row.documentId);
      }
    } catch (error) {
      if (!(error instanceof ProviderRegistryError)) {
        console.warn(
          `[document-attachments] provider reconciliation failed for follow-up document ${row.documentId}:`,
          error,
        );
      }
    }
  }
  return { providerReadyDocumentIds: ready, documentIds: rows.map((row) => row.documentId) };
}

/** Advance active grants to approved current revisions inside the reopen transaction. */
export async function advanceTaskDocumentAttachmentsForFollowupInTransaction(
  tx: Tx,
  input: {
    taskId: string;
    requestingUserId?: string;
    eventActor: AttachmentEventActor;
    prepared: PreparedFollowupAttachmentAdvance;
  },
): Promise<TaskDocumentAttachmentProducerResult> {
  const [owner] = await tx
    .select({ task: tasks, accountId: projects.accountId })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, input.taskId))
    .limit(1)
    .for(TASK_ROW_LOCK, { of: tasks });
  if (!owner) throw new Error("follow-up attachment task not found");
  const readyProviderIds = new Set(input.prepared.providerReadyDocumentIds);
  const rows = await tx
    .select({
      attachment: taskAttachments,
      documentId: documents.id,
      documentProjectId: documents.projectId,
      documentState: documents.state,
      currentRevisionId: documents.currentRevisionId,
      documentSequence: documents.seq,
      documentAccountId: projects.accountId,
      documentProjectSlug: projects.slug,
      bindingId: documentBindings.id,
    })
    .from(taskAttachments)
    .innerJoin(
      documents,
      and(
        eq(documents.projectId, taskAttachments.sourceProjectId),
        eq(documents.id, taskAttachments.documentId),
      ),
    )
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .leftJoin(
      documentBindings,
      and(
        eq(documentBindings.documentId, documents.id),
        eq(documentBindings.projectId, documents.projectId),
        eq(documentBindings.state, "live"),
      ),
    )
    .where(
      and(
        eq(taskAttachments.accountId, owner.accountId),
        eq(taskAttachments.taskProjectId, owner.task.projectId),
        eq(taskAttachments.taskId, owner.task.id),
        input.prepared.documentIds
          ? inArray(documents.id, [...input.prepared.documentIds])
          : undefined,
        activeDocumentTaskAttachmentSql(taskAttachments),
      ),
    )
    .orderBy(asc(taskAttachments.createdAt), asc(taskAttachments.id))
    .for("update", { of: [taskAttachments, documents] });

  if (rows.length > 0 && input.requestingUserId !== undefined) {
    const [member] = await tx
      .select({ id: members.id })
      .from(members)
      .where(
        and(
          eq(members.organizationId, owner.accountId),
          eq(members.userId, input.requestingUserId),
        ),
      )
      .limit(1)
      .for("share");
    if (!member) throw new Error("follow-up attachment advance is not authorized");
  }
  if (rows.length > 0 && input.eventActor.kind === "agent") {
    const [agent] = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, input.eventActor.id), eq(agents.taskId, owner.task.id)))
      .limit(1)
      .for("share");
    if (!agent) throw new Error("follow-up attachment agent is not authorized");
  }

  const advanced: DocumentTaskAttachmentRow[] = [];
  const notices: DocumentAttachmentNoticeTrigger[] = [];
  for (const raw of rows) {
    const row = { ...raw, attachment: asDocumentTaskAttachment(raw.attachment) };
    if (
      row.documentState !== "live" ||
      row.currentRevisionId === null ||
      row.documentAccountId !== owner.accountId
    ) {
      continue;
    }
    if (row.bindingId !== null && !readyProviderIds.has(row.documentId)) continue;
    if (row.currentRevisionId === row.attachment.consumedRevisionId) continue;
    const revisions = await tx
      .select({ id: documentRevisions.id, version: documentRevisions.version })
      .from(documentRevisions)
      .where(
        and(
          eq(documentRevisions.projectId, row.documentProjectId),
          eq(documentRevisions.documentId, row.documentId),
          inArray(documentRevisions.id, [row.attachment.consumedRevisionId, row.currentRevisionId]),
        ),
      );
    const previous = revisions.find(
      (revision) => revision.id === row.attachment.consumedRevisionId,
    );
    const current = revisions.find((revision) => revision.id === row.currentRevisionId);
    if (!previous || !current || current.version <= previous.version) continue;
    const now = new Date();
    const [updatedRow] = await tx
      .update(taskAttachments)
      .set({ consumedRevisionId: current.id, updatedAt: now })
      .where(
        and(
          eq(taskAttachments.id, row.attachment.id),
          eq(taskAttachments.consumedRevisionId, row.attachment.consumedRevisionId),
          activeDocumentTaskAttachmentSql(taskAttachments),
        ),
      )
      .returning();
    if (!updatedRow) throw new Error("follow-up attachment changed while advancing");
    const updated = asDocumentTaskAttachment(updatedRow);
    const previousRevisionRef = formatDocumentRevisionRef(
      row.documentProjectSlug,
      row.documentSequence,
      previous.version,
    );
    const nextRevisionRef = formatDocumentRevisionRef(
      row.documentProjectSlug,
      row.documentSequence,
      current.version,
    );
    advanced.push(updated);
    notices.push(
      await recordProducerAttachmentChange(tx, {
        taskId: owner.task.id,
        attachmentId: updated.id,
        documentId: updated.documentId,
        documentProjectId: updated.documentProjectId,
        operation: "advance",
        previousRevisionRef,
        nextRevisionRef,
        actor: input.eventActor,
        source: "successful_followup",
      }),
    );
  }
  return { attachments: advanced, notices };
}
