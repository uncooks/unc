import { and, eq } from "drizzle-orm";

import { extractAgentTaskRefs } from "@/lib/document-ref-ingress";
import { formatDocumentRevisionRef } from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import {
  lockNormalWorkAccounts,
  lockNormalWorkProjects,
  NormalWorkPreparationChangedError,
} from "@/server/db/normal-work-authority";
import { documentKinds, documentRevisions, documents, tasks } from "@/server/db/schema";
import {
  dispatchDocumentAttachmentNotices,
  insertParentAgentDocumentAttachmentInTransaction,
  requireLiveDocument,
  recordDocumentAttachmentOriginInTransaction,
  revokeDocumentAttachmentAsHumanInTransaction,
  reserveDocumentAttachmentNoticesInTransaction,
  type DocumentAttachmentNoticeTrigger,
} from "@/server/engine/document-attachments";
import { resolveEffectiveDocumentAttachment } from "@/server/engine/document-effective-attachments";
import { resolveTaskDocumentAgentAccess } from "@/server/engine/documents";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import { requestCanvasPulls } from "@/server/integrations/slack/canvas-pull-demand";
import {
  applyTaskRefAttachmentsInTransaction,
  discoverTaskRefAttachmentsInTransaction,
  lockTaskRefAttachmentAuthorityInTransaction,
  lockTaskRefAttachmentOwnersInTransaction,
  validateTaskRefAttachmentsInTransaction,
  type PreparedTaskRefAttachments,
  type TaskRefAttachmentAdmission,
} from "@/server/engine/task-ref-attachments";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { runAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import type { Tx } from "@/server/task-state/tx";

/** What one transaction attempt granted. Published once that attempt commits. */
export interface ParentAgentDocumentGrants {
  emitted: EmittedSystemInputs;
  notices: DocumentAttachmentNoticeTrigger[];
}

/** After commit: publishes the attachment events, then notifies the child coordinators. */
export async function publishParentAgentDocumentGrants(
  db: AppDb,
  value: ParentAgentDocumentGrants | readonly ParentAgentDocumentGrants[] | null | undefined,
): Promise<void> {
  if (!value) return;
  const values: readonly ParentAgentDocumentGrants[] = "emitted" in value ? [value] : value;
  for (const each of values) await each.emitted.publish(db);
  const notices = values.flatMap((each) => each.notices);
  if (notices.length === 0) return;
  runAfterCommit(db, "parent agent document attachment notices", async (root) => {
    await dispatchDocumentAttachmentNotices(root, notices);
  });
}

interface ParentAgentTaskRefsInput {
  session: ResolvedMcpSession;
  destinationProjectId: string;
  /** Absent only for a freshly created child. */
  taskId?: string;
  /** The exact accepted text, without generated or relayed context. */
  markdown: readonly (string | null | undefined)[];
  origin?: "setup" | "independent";
  /** Combined saved fields, for release only. */
  retainedSetupMarkdown?: readonly (string | null | undefined)[];
  extraTaskIds?: readonly string[];
}

function extractParentAgentTaskRefs(texts: ParentAgentTaskRefsInput["markdown"]) {
  const refs = texts.flatMap((text) => (text ? extractAgentTaskRefs(text) : []));
  return [...new Map(refs.map((ref) => [ref.value, ref])).values()];
}

/** Compare authored citations discovered at the root with the locked, accepted text. */
export function parentAgentTaskCitationsChanged(
  prepared: PreparedParentAgentTaskRefs | undefined,
  markdown: ParentAgentTaskRefsInput["markdown"],
  retainedSetupMarkdown?: ParentAgentTaskRefsInput["retainedSetupMarkdown"],
): boolean {
  const expected = prepared && parentTaskRefs.get(prepared);
  return (
    refValues(expected?.markdown ?? []) !== refValues(markdown) ||
    refValues(expected?.retainedSetupMarkdown ?? []) !== refValues(retainedSetupMarkdown ?? [])
  );
}

function refValues(markdown: ParentAgentTaskRefsInput["markdown"]): string {
  return JSON.stringify(
    extractParentAgentTaskRefs(markdown)
      .map((ref) => ref.value)
      .sort(),
  );
}

export interface PreparedParentAgentTaskRefs {
  readonly attachmentRefs: PreparedTaskRefAttachments;
}

const parentTaskRefs = new WeakMap<PreparedParentAgentTaskRefs, ParentAgentTaskRefsInput>();

/**
 * Discovery only. Before owner locks take the account, G authority and sorted
 * project prefix, then include attachmentRefs in the joint owner batch.
 * Pass this exact proof down the same transaction tree, never rediscover
 * after the owner batch. Replays do not prepare or apply grants.
 */
export async function discoverParentAgentTaskRefsInTransaction(
  tx: Tx,
  input: ParentAgentTaskRefsInput,
): Promise<PreparedParentAgentTaskRefs | undefined> {
  const { session, destinationProjectId } = input;
  if (session.childParent !== "collab") return undefined;
  const refs = extractParentAgentTaskRefs(input.markdown);
  if (!refs.length && input.retainedSetupMarkdown === undefined && !input.extraTaskIds?.length)
    return undefined;
  const attachmentRefs = await discoverTaskRefAttachmentsInTransaction(tx, {
    accountId: session.accountId,
    projectId: destinationProjectId,
    taskId: input.taskId,
    refs,
    actor: { kind: "agent", session },
    origin: input.origin ?? "independent",
    retainedSetupRefs:
      input.retainedSetupMarkdown === undefined
        ? undefined
        : extractParentAgentTaskRefs(input.retainedSetupMarkdown),
    extraTaskIds: input.extraTaskIds,
  });
  const prepared = Object.freeze({ attachmentRefs });
  parentTaskRefs.set(prepared, {
    ...input,
    markdown: [...input.markdown],
    retainedSetupMarkdown: input.retainedSetupMarkdown && [...input.retainedSetupMarkdown],
  });
  return prepared;
}

/** Complete the ordered retention prefix before entering an accepting owner. */
export async function lockParentAgentTaskRefsInTransaction(
  tx: Tx,
  prepared: PreparedParentAgentTaskRefs | undefined,
  beforeProjects?: () => Promise<void>,
): Promise<void> {
  if (!prepared) return;
  const input = parentTaskRefs.get(prepared);
  if (!input) throw new Error("Missing collab citation preparation");
  await lockNormalWorkAccounts(tx, { accountIds: [input.session.accountId] });
  await beforeProjects?.();
  await lockTaskRefAttachmentAuthorityInTransaction(tx, prepared.attachmentRefs);
  await lockNormalWorkProjects(tx, prepared.attachmentRefs.projectIds);
  await lockTaskRefAttachmentOwnersInTransaction(tx, prepared.attachmentRefs);
}

export interface ParentAgentTaskRefAdmission {
  readonly preparedWireframeCitations: TaskRefAttachmentAdmission["preparedWireframeCitations"];
}

const parentTaskAdmissions = new WeakMap<
  ParentAgentTaskRefAdmission,
  {
    input: ParentAgentTaskRefsInput;
    childTaskId: string;
    admission: TaskRefAttachmentAdmission;
  }
>();

/** Validate the exact citations before any secondary wireframe checks, in the accepting writer. */
export async function validateParentAgentTaskRefsInTransaction(
  tx: Tx,
  prepared: PreparedParentAgentTaskRefs | undefined,
  childTaskId: string,
): Promise<ParentAgentTaskRefAdmission | undefined> {
  if (!prepared) return undefined;
  const input = parentTaskRefs.get(prepared);
  if (!input) throw new Error("Missing collab citation preparation");
  if (input.taskId !== undefined && input.taskId !== childTaskId)
    throw new McpToolError("attachment recipient changed; retry");
  const admission = await validateTaskRefAttachmentsInTransaction(
    tx,
    prepared.attachmentRefs,
    childTaskId,
  );
  const proof = Object.freeze({ preparedWireframeCitations: admission.preparedWireframeCitations });
  parentTaskAdmissions.set(proof, { input, childTaskId, admission });
  return proof;
}

/** Commit only with the accepted mutation, from the same writer that validated this proof. */
export async function applyParentAgentTaskRefsInTransaction(
  tx: Tx,
  proof: ParentAgentTaskRefAdmission | undefined,
): Promise<ParentAgentDocumentGrants> {
  const grants: ParentAgentDocumentGrants = { emitted: new EmittedSystemInputs(), notices: [] };
  if (!proof) return grants;
  const validated = parentTaskAdmissions.get(proof);
  if (!validated) throw new Error("Missing collab citation admission");
  const { input, childTaskId, admission } = validated;
  await applyTaskRefAttachmentsInTransaction(tx, admission);
  if (!admission.parentDocuments.length && !admission.releasedParentDocuments.length) return grants;

  const { session, destinationProjectId } = input;
  const [parent] = await tx
    .select({ createdBy: tasks.createdBy })
    .from(tasks)
    .where(eq(tasks.id, session.taskId));
  if (!parent) throw new McpToolError("task not found");

  for (const dropped of admission.releasedParentDocuments) {
    const revoked = await revokeDocumentAttachmentAsHumanInTransaction(
      tx,
      { projectId: dropped.sourceProjectId, userId: parent.createdBy },
      { documentId: dropped.documentId, taskId: childTaskId, setupOnly: true },
      "ignore",
    );
    if (revoked?.notice) grants.notices.push(revoked.notice);
  }

  const attached: string[] = [];
  for (const target of admission.parentDocuments) {
    const [document] = await tx
      .select()
      .from(documents)
      .where(and(eq(documents.id, target.documentId), eq(documents.projectId, target.projectId)));
    if (!document) throw new NormalWorkPreparationChangedError();
    requireLiveDocument(document);
    const [kind] = await tx
      .select({ name: documentKinds.name })
      .from(documentKinds)
      .where(
        and(eq(documentKinds.projectId, document.projectId), eq(documentKinds.name, document.kind)),
      );
    if (!kind) throw new McpToolError("document kind is unavailable in its owning project");

    const access = await resolveTaskDocumentAgentAccess(tx, session, document, { lock: true });
    if (access === null) throw new NormalWorkPreparationChangedError();
    const existing = await resolveEffectiveDocumentAttachment(tx, {
      taskId: childTaskId,
      documentId: document.id,
      lock: true,
    });
    const origin = input.origin ?? "independent";
    if (existing?.own) await recordDocumentAttachmentOriginInTransaction(tx, existing.own, origin);
    if (existing) continue;

    const [revision] = await tx
      .select({ id: documentRevisions.id, version: documentRevisions.version })
      .from(documentRevisions)
      .where(
        and(
          eq(documentRevisions.projectId, document.projectId),
          eq(documentRevisions.documentId, document.id),
          eq(documentRevisions.id, target.revisionId ?? document.currentRevisionId),
        ),
      );
    if (!revision) throw new McpToolError("document revision not found");
    grants.notices.push(
      await insertParentAgentDocumentAttachmentInTransaction(tx, {
        accountId: session.accountId,
        task: { id: childTaskId, projectId: destinationProjectId },
        document,
        revision: {
          id: revision.id,
          ref: formatDocumentRevisionRef(target.projectSlug, document.seq, revision.version),
        },
        agentAccess: target.projectId === destinationProjectId ? "read" : access,
        grantedByUserId: parent.createdBy,
        agentId: session.agentId,
        origin,
      }),
    );
    attached.push(document.id);
  }
  await requestCanvasPulls(tx, { documentIds: attached });
  await reserveDocumentAttachmentNoticesInTransaction(tx, grants.notices, grants.emitted);
  return grants;
}
