import { activeDocumentTaskAttachmentSql } from "@/server/db/task-attachment-rows";
import { sqlProfileFixture } from "./sql-profile/context";
import { and, eq } from "drizzle-orm";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import type { AppDb } from "@/server/db/client";
import { documents, events, taskAttachments } from "@/server/db/schema";
import { createDocumentAsHuman } from "@/server/engine/documents";
import { grantDocumentAttachmentAsHuman } from "@/server/engine/document-attachments";
import { mcpAskChild } from "@/server/engine/ask-child";
import { formatTaskRef } from "@/lib/unc-ref";
import { expect } from "vitest";
import { scaffoldCollabChildAdmission, scaffoldTask } from "./fixtures";

/** A library document a member can cite in browser text. */
export const citableDocument = sqlProfileFixture("citableDocument", citableDocumentImpl);

async function citableDocumentImpl(db: AppDb, actor: { projectId: string; userId: string }) {
  return createDocumentAsHuman(db, actor, {
    placement: "library",
    title: `Cited document ${crypto.randomUUID()}`,
    kind: GENERAL_DOCUMENT_KIND_NAME,
    body: "# Cited",
    rationale: "Document grant coverage.",
  });
}

/** Ids of the documents the task holds an active attachment to. */
export const attachedDocumentIds = sqlProfileFixture(
  "attachedDocumentIds",
  attachedDocumentIdsImpl,
);

async function attachedDocumentIdsImpl(db: AppDb, taskId: string): Promise<string[]> {
  const rows = await db
    .select({ documentId: taskAttachments.documentId })
    .from(taskAttachments)
    .where(
      and(eq(taskAttachments.taskId, taskId), activeDocumentTaskAttachmentSql(taskAttachments)),
    );
  return rows.flatMap((row) => (row.documentId === null ? [] : [row.documentId]));
}

/**
 * A collab whose `ask_child` cited a third project's document: the linked child
 * holds the propagated attachment, and its grant event names the collab's agent.
 */
export const seedCollabCitedChildGrant = sqlProfileFixture(
  "seedCollabCitedChildGrant",
  seedCollabCitedChildGrantImpl,
);

async function seedCollabCitedChildGrantImpl(db: AppDb) {
  const f = await scaffoldCollabChildAdmission(db);
  const home = await scaffoldTask(db, {
    accountId: f.parent.accountId,
    userId: f.parent.userId,
    withWorker: false,
    taskNumber: 91,
    taskSlug: "cited-home",
  });
  const human = { projectId: home.projectId, userId: home.userId };
  const document = await citableDocumentImpl(db, human);
  await grantDocumentAttachmentAsHuman(db, human, {
    documentId: document.id,
    taskId: f.parent.taskId,
    role: "reference",
    agentAccess: "read",
  });
  await mcpAskChild(db, f.session, {
    ref: formatTaskRef(f.child.projectSlug, f.child.taskNumber),
    content: `See ${document.resultRef.replace(/-\d+$/, "")}`,
  });
  const [attachment] = await db
    .select()
    .from(taskAttachments)
    .where(
      and(
        eq(taskAttachments.taskId, f.child.taskId),
        activeDocumentTaskAttachmentSql(taskAttachments),
      ),
    );
  if (attachment?.documentId !== document.id) throw new Error("propagated grant missing");
  return { ...f, document, attachment };
}

/** The propagated attachment, its document and its grant event all survive the collab. */
export async function expectCollabCitedGrantSurvives(
  db: AppDb,
  seeded: Awaited<ReturnType<typeof seedCollabCitedChildGrantImpl>>,
): Promise<void> {
  const [attachment] = await db
    .select()
    .from(taskAttachments)
    .where(eq(taskAttachments.id, seeded.attachment.id));
  expect(attachment).toMatchObject({ taskId: seeded.child.taskId, revokedAt: null });
  expect(
    await db
      .select({ id: documents.id })
      .from(documents)
      .where(eq(documents.id, seeded.document.id)),
  ).toEqual([{ id: seeded.document.id }]);
  const granted = await db
    .select()
    .from(events)
    .where(
      and(
        eq(events.taskId, seeded.child.taskId),
        eq(events.eventType, "TaskDocumentAttachmentChanged"),
      ),
    );
  expect(granted).toHaveLength(1);
  expect(granted[0]?.agentId).toBeNull();
  expect(granted[0]?.payload).toMatchObject({
    actor: { kind: "agent", id: seeded.session.agentId },
    source: "parent_agent_reference",
  });
}
