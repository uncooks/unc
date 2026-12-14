import { sqlProfileFixture } from "./sql-profile/context";
import { updateTaskPolicy } from "./fixtures";

import { ulid } from "ulid";
import { resultItems } from "@/server/db/schema";
import {
  advanceDocumentAttachmentAsHuman,
  grantDocumentAttachmentAsHuman,
} from "@/server/engine/document-attachments";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";
import { commitResultSubmission } from "@/server/engine/results/submission";
import type { AppDb } from "@/server/db/client";
import { scaffoldTask } from "./fixtures";

export const revisionResultFixture = sqlProfileFixture(
  "revisionResultFixture",
  revisionResultFixtureImpl,
);

async function revisionResultFixtureImpl(
  db: AppDb,
  identity?: { accountId: string; userId: string },
) {
  const task = await scaffoldTask(db, {
    ...identity,
    withWorker: false,
    taskNumber: 7901,
    taskSlug: "revision-result-base",
    coordinatorState: "working",
  });
  await updateTaskPolicy(db, task.taskId, {
    deliveryCode: "not_required",
    resultRequirement: "required",
    validationEffort: "off",
  });
  const actor = { projectId: task.projectId, userId: task.userId };
  const first = await createDocumentAsHuman(db, actor, {
    placement: "library",
    title: "Revision evidence",
    kind: "general",
    body: "Original\nKeep",
    rationale: "Create the first consumed revision.",
  });
  const grant = await grantDocumentAttachmentAsHuman(db, actor, {
    taskId: task.taskId,
    documentId: first.id,
    revisionId: first.revision.id,
    role: "dependency",
    agentAccess: "edit",
  });
  const second = await saveDocumentAsHuman(db, actor, {
    documentId: first.id,
    version: first.version,
    title: first.title,
    kind: first.kind,
    body: "Middle\nKeep\nIntermediate-only",
    rationale: "Create an intermediate revision.",
  });
  const current = await saveDocumentAsHuman(db, actor, {
    documentId: first.id,
    version: second.version,
    title: first.title,
    kind: first.kind,
    body: "Final\nKeep\nAdded",
    rationale: "Create the submitted revision.",
  });
  await advanceDocumentAttachmentAsHuman(db, actor, {
    taskId: task.taskId,
    documentId: first.id,
    revisionId: current.revision.id,
    expectedConsumedRevisionId: first.revision.id,
  });
  return { task, actor, first, second, current, grant };
}

export const submitRevisionResult = sqlProfileFixture(
  "submitRevisionResult",
  submitRevisionResultImpl,
);

function submitRevisionResultImpl(
  db: AppDb,
  fixture: Awaited<ReturnType<typeof revisionResultFixture>>,
  commandId = "revision-result-submit",
  include: readonly string[] = [fixture.current.resultRef],
) {
  return commitResultSubmission(db, {
    taskId: fixture.task.taskId,
    projectId: fixture.task.projectId,
    coordinatorAgentId: fixture.task.coordinator.id,
    executionGeneration: 0,
    expectedCycle: 1,
    request: {
      commandId,
      summary: "Review the frozen revision",
      include: [...include],
    },
    repository: null,
  });
}

export const insertRevisionResultItem = sqlProfileFixture(
  "insertRevisionResultItem",
  insertRevisionResultItemImpl,
);

async function insertRevisionResultItemImpl(
  db: AppDb,
  input: {
    projectId: string;
    attemptId: string;
    documentId: string;
    revisionId: string;
    baseRevisionId?: string | null;
  },
) {
  return await db.insert(resultItems).values({
    id: ulid(),
    projectId: input.projectId,
    attemptId: input.attemptId,
    position: 0,
    registeredType: "document_revision",
    role: "primary",
    title: "Revision evidence",
    documentId: input.documentId,
    documentRevisionId: input.revisionId,
    baseDocumentRevisionId: input.baseRevisionId ?? null,
    displayMetadata: {},
  });
}
