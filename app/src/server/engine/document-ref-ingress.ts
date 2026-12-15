import { bestEffortInSavepoint } from "@/server/db/best-effort-savepoint";
import { providerRegistry } from "@/server/integrations/provider-registry";
import { and, eq } from "drizzle-orm";

import {
  extractDirectHumanDocumentRefs,
  extractDirectHumanTaskRefs,
  type DirectHumanDocumentRefInput,
} from "@/lib/document-ref-ingress";
import {
  accounts,
  documentRevisions,
  documents,
  members,
  projects,
  taskAttachments,
  tasks,
} from "@/server/db/schema";
import {
  grantDocumentAttachmentAsHumanInTransaction,
  reserveDocumentAttachmentNoticesInTransaction,
  revokeDocumentAttachmentAsHumanInTransaction,
  updateDocumentAttachmentAccessAsHumanInTransaction,
  type DocumentAttachmentNoticeTrigger,
  type DocumentAttachmentOrigin,
} from "@/server/engine/document-attachments";
import { McpToolError } from "@/server/engine/delivery";
import type { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import type { Tx } from "@/server/task-state/tx";
import type { IntegrationProvider as InstallationProvider } from "@/server/db/schema";
import {
  isNormalWorkProjectAuthorityHeld,
  lockNormalWorkAccounts,
  lockNormalWorkProjects,
  NormalWorkPreparationChangedError,
} from "@/server/db/normal-work-authority";
import { activeDocumentTaskAttachmentSql } from "@/server/db/task-attachment-rows";
import {
  applyTaskRefAttachmentsInTransaction,
  discoverTaskRefAttachmentsInTransaction,
  prelockTaskRefAttachmentsInTransaction,
  validateTaskRefAttachmentsInTransaction,
  type PreparedTaskRefAttachments,
  type TaskRefAttachmentAdmission,
} from "@/server/engine/task-ref-attachments";
import {
  associateWireframeReferencesInTransaction,
  detachRemovedWireframeReferencesInTransaction,
} from "@/server/engine/wireframe-ref-ingress";
import { getTransactionParent } from "@/server/db/transaction-scope";
import { requestCanvasPulls } from "@/server/integrations/slack/canvas-pull-demand";

export interface ResolvedIngressDocument {
  documentId: string;
  documentProjectId: string;
  revisionId: string | null;
}

export interface PreparedDirectHumanDocumentRefs {
  taskId: string;
  accountId: string;
  projectId: string;
  documents: readonly ResolvedIngressDocument[];
  rejected: boolean;
}

export interface AttachDirectHumanDocumentRefsInput extends DirectHumanDocumentRefInput {
  userId: string;
  taskId: string;
  origin?: DocumentAttachmentOrigin;
  exactNoticeTarget?: { agentId: number; executionGeneration: number };
  /**
   * Collects the attachment notices' `SystemInput` rows. Publish it once this
   * transaction commits, or the coordinator reads a notice no viewer will see.
   */
  emitted: EmittedSystemInputs;
  /** Refs that fail resolution or human authorization can be inert rather than fatal. */
  unresolvable?: "throw" | "ignore";
  /** Called for each unavailable or unauthorized ref ignored by this admission. */
  onRejectedRef?: () => void;
  /** Transaction-local identities prepared before the canonical reopen owner lock. */
  prepared?: PreparedDirectHumanDocumentRefs;
  /** The canonical writer reserves notices only after all write resources are held. */
  deferNotices?: boolean;
  /** Registered provider contribution; document identities originate in the authenticated original. */
  documentMention?: { provider: InstallationProvider; originalDocumentIds: readonly string[] };
  /** Authenticated routing coordinates provider effects after original-target filtering. */
  providerSynchronization?: "deferred";
  /**
   * Documents whose existing read-only attachment a cited ref upgrades to
   * edit. Only an answer to a `request_document_access` question passes this:
   * there the user granted edit explicitly, while an ordinary mention keeps an
   * existing attachment as it is.
   */
  upgradeReadToEditDocumentIds?: ReadonlySet<string>;
}

async function resolveIngressDocument(
  tx: Tx,
  accountId: string,
  ref: ReturnType<typeof extractDirectHumanDocumentRefs>[number],
): Promise<{ ok: true; value: ResolvedIngressDocument } | { ok: false; reason: string }> {
  const [row] = await tx
    .select({
      documentId: documents.id,
      documentProjectId: documents.projectId,
      currentRevisionId: documents.currentRevisionId,
      accountSlug: accounts.slug,
    })
    .from(documents)
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .innerJoin(accounts, eq(accounts.id, projects.accountId))
    .where(
      and(
        eq(projects.accountId, accountId),
        eq(projects.slug, ref.projectSlug),
        eq(documents.seq, ref.documentSequence),
        eq(documents.state, "live"),
      ),
    )
    .limit(1);
  if (
    !row ||
    row.currentRevisionId === null ||
    (ref.accountSlug && ref.accountSlug !== row.accountSlug)
  ) {
    return { ok: false, reason: "document not found" };
  }
  if (ref.revision === null) {
    return {
      ok: true,
      value: {
        documentId: row.documentId,
        documentProjectId: row.documentProjectId,
        revisionId: null,
      },
    };
  }
  const [revision] = await tx
    .select({ id: documentRevisions.id })
    .from(documentRevisions)
    .where(
      and(
        eq(documentRevisions.projectId, row.documentProjectId),
        eq(documentRevisions.documentId, row.documentId),
        eq(documentRevisions.version, ref.revision),
      ),
    )
    .limit(1);
  if (!revision) return { ok: false, reason: "document revision not found" };
  return {
    ok: true,
    value: {
      documentId: row.documentId,
      documentProjectId: row.documentProjectId,
      revisionId: revision.id,
    },
  };
}

/** Optional text refs may lose member/document authority or a conditional attachment write. */
function isAttachmentIngressRefusal(error: Error): boolean {
  return error instanceof McpToolError && !error.failure && error.cause === undefined;
}

interface ReconcileTarget extends ResolvedIngressDocument {
  operation: "grant" | "revoke";
}

async function resolveIngressDocuments(
  tx: Tx,
  accountId: string,
  refs: ReturnType<typeof extractDirectHumanDocumentRefs>,
  unresolvable: "throw" | "ignore",
  onRejectedRef?: () => void,
): Promise<Map<string, ResolvedIngressDocument>> {
  const byDocument = new Map<string, ResolvedIngressDocument>();
  for (const ref of refs) {
    const resolved = await resolveIngressDocument(tx, accountId, ref);
    if (!resolved.ok) {
      if (unresolvable === "throw") throw new McpToolError(resolved.reason);
      onRejectedRef?.();
      continue;
    }
    const document = resolved.value;
    if (!byDocument.has(document.documentId)) byDocument.set(document.documentId, document);
  }
  return byDocument;
}

export async function prepareDirectHumanDocumentRefsInTransaction(
  tx: Tx,
  input: DirectHumanDocumentRefInput & {
    taskId: string;
    projectId?: string;
    userId?: string;
    unresolvable?: "throw" | "ignore";
    /** Host discovered by the caller's authorized read; membership is rechecked under its locks. */
    host?: { projectId: string; accountId: string };
  },
): Promise<PreparedDirectHumanDocumentRefs> {
  const [host] = input.host
    ? [input.host]
    : input.projectId === undefined
      ? await tx
          .select({ accountId: projects.accountId, projectId: projects.id })
          .from(tasks)
          .innerJoin(projects, eq(projects.id, tasks.projectId))
          .where(eq(tasks.id, input.taskId))
          .limit(1)
      : await tx
          .select({ accountId: projects.accountId, projectId: projects.id })
          .from(projects)
          .where(eq(projects.id, input.projectId))
          .limit(1);
  if (!host) throw new McpToolError("attachment task not found");
  if (input.userId !== undefined && !input.host) {
    const [member] = await tx
      .select({ id: members.id })
      .from(members)
      .where(and(eq(members.organizationId, host.accountId), eq(members.userId, input.userId)))
      .limit(1);
    if (!member) throw new McpToolError("attachment task not found");
  }
  const rejected: true[] = [];
  const resolved = await resolveIngressDocuments(
    tx,
    host.accountId,
    extractDirectHumanDocumentRefs(input),
    input.unresolvable ?? "ignore",
    () => {
      rejected.push(true);
    },
  );
  return {
    taskId: input.taskId,
    accountId: host.accountId,
    projectId: host.projectId,
    documents: [...resolved.values()],
    rejected: rejected.length > 0,
  };
}

export async function revalidateDirectHumanDocumentRefsInTransaction(
  tx: Tx,
  input: DirectHumanDocumentRefInput & {
    taskId: string;
    projectId?: string;
    userId?: string;
    unresolvable?: "throw" | "ignore";
  },
  prepared: PreparedDirectHumanDocumentRefs,
): Promise<void> {
  const current = await prepareDirectHumanDocumentRefsInTransaction(tx, input);
  const identity = (refs: PreparedDirectHumanDocumentRefs) =>
    JSON.stringify({
      taskId: refs.taskId,
      projectId: refs.projectId,
      accountId: refs.accountId,
      rejected: refs.rejected,
      documents: [...refs.documents].sort((a, b) => a.documentId.localeCompare(b.documentId)),
    });
  if (identity(current) !== identity(prepared)) throw new NormalWorkPreparationChangedError();
}

/** Native root only: discovery is read-only, then account/project authority precedes owners. */
export async function prepareNormalDirectHumanDocumentRefsInTransaction(
  tx: Tx,
  input: DirectHumanDocumentRefInput & {
    taskId: string;
    projectId?: string;
    userId: string;
    unresolvable?: "throw" | "ignore";
    /**
     * Host from the caller's authorized discovery. Its account is locked directly;
     * the caller rechecks membership after its task lock.
     */
    host?: { projectId: string; accountId: string };
    /**
     * The task's text before the edit. Its documents' projects join the locked
     * set, so a later revoke re-locks held projects instead of locking one
     * after the task row.
     */
    revocableText?: string;
  },
): Promise<PreparedDirectHumanDocumentRefs> {
  const prepared = await prepareDirectHumanDocumentRefsInTransaction(tx, input);
  const revocable = input.revocableText
    ? await resolveIngressDocuments(
        tx,
        prepared.accountId,
        extractDirectHumanDocumentRefs({
          kind: "direct_human_message",
          normalizedText: input.revocableText,
          urlPolicy: input.urlPolicy,
        }),
        "ignore",
      )
    : new Map<string, ResolvedIngressDocument>();
  const projectIds = [
    prepared.projectId,
    ...prepared.documents.map((document) => document.documentProjectId),
    ...[...revocable.values()].map((document) => document.documentProjectId),
  ];
  // Documents resolve only inside the host account, so a known host names every account.
  await lockNormalWorkAccounts(
    tx,
    input.host ? { accountIds: [input.host.accountId] } : { projectIds },
  );
  await lockNormalWorkProjects(tx, projectIds);
  if (!input.host || prepared.documents.length > 0 || prepared.rejected)
    await revalidateDirectHumanDocumentRefsInTransaction(tx, input, prepared);
  return prepared;
}

interface DirectHumanTaskRefsInput extends DirectHumanDocumentRefInput {
  host: { projectId: string; accountId: string };
  /** Omit for fresh creation only; the insert supplies the recipient at admission. */
  taskId?: string;
  userId: string;
  origin?: DocumentAttachmentOrigin;
  /** Both saved fields after the edit, used only to release existing setup claims. */
  retainedSetupText?: string;
  extraTaskIds?: readonly string[];
  bestEffortLocalWireframes?: true;
  unresolvable?: "throw" | "ignore";
}

export interface PreparedDirectHumanTaskRefs {
  readonly input: DirectHumanTaskRefsInput;
  readonly refs: PreparedTaskRefAttachments | null;
  readonly documents: PreparedDirectHumanDocumentRefs | null;
  readonly projectIds: readonly string[];
  readonly taskIds: readonly string[];
}

/** Discovery is read-only. Merge these participants into the interaction's root prefix. */
export async function discoverDirectHumanTaskRefsInTransaction(
  tx: Tx,
  input: DirectHumanTaskRefsInput,
): Promise<PreparedDirectHumanTaskRefs> {
  const { host, taskId, userId, retainedSetupText, extraTaskIds } = input;
  const parsed = extractDirectHumanTaskRefs(input);
  const retainedSetupRefs =
    retainedSetupText === undefined
      ? undefined
      : extractDirectHumanTaskRefs({
          kind: "direct_human_message",
          normalizedText: retainedSetupText,
          urlPolicy: input.urlPolicy,
        });
  const refs =
    parsed.length || retainedSetupRefs !== undefined || extraTaskIds?.length
      ? await discoverTaskRefAttachmentsInTransaction(tx, {
          ...host,
          ...{ bestEffortLocalWireframes: input.bestEffortLocalWireframes },
          taskId,
          actor: { kind: "human", userId },
          refs: parsed,
          retainedSetupRefs,
          origin: input.origin ?? "independent",
          extraTaskIds,
        })
      : null;
  const documents = extractDirectHumanDocumentRefs(input).length
    ? await prepareDirectHumanDocumentRefsInTransaction(tx, { ...input, taskId: taskId ?? "" })
    : null;
  return {
    refs,
    documents,
    input,
    projectIds: refs?.projectIds ?? [host.projectId],
    taskIds: refs?.taskIds ?? [],
  };
}

/** For roots with no additional authority prefix. */
export async function prelockDirectHumanTaskRefsInTransaction(
  tx: Tx,
  prepared: PreparedDirectHumanTaskRefs,
): Promise<void> {
  if (prepared.refs) await prelockTaskRefAttachmentsInTransaction(tx, prepared.refs);
  else {
    await lockNormalWorkAccounts(tx, { accountIds: [prepared.input.host.accountId] });
    await lockNormalWorkProjects(tx, prepared.projectIds);
  }
}

/** Before every specialized writer, recheck the full joint authority and target batch. */
export async function validateDirectHumanTaskRefsInTransaction(
  tx: Tx,
  prepared: PreparedDirectHumanTaskRefs,
  taskId: string,
): Promise<TaskRefAttachmentAdmission | null> {
  const admission = prepared.refs
    ? await validateTaskRefAttachmentsInTransaction(tx, prepared.refs, taskId)
    : null;
  if (prepared.documents)
    await revalidateDirectHumanDocumentRefsInTransaction(
      tx,
      { ...prepared.input, projectId: prepared.input.host.projectId, taskId },
      { ...prepared.documents, taskId },
    );
  return admission;
}

/** Browser setup writes use the same admission for local participation, document effects and pins. */
export async function applyDirectHumanTaskRefsInTransaction(
  tx: Tx,
  options: Pick<
    AttachDirectHumanDocumentRefsInput,
    "exactNoticeTarget" | "deferNotices" | "upgradeReadToEditDocumentIds"
  > & {
    prepared: PreparedDirectHumanTaskRefs;
    admission?: TaskRefAttachmentAdmission | null;
    taskId: string;
    emitted: EmittedSystemInputs;
    previousSetupText?: string;
  },
): Promise<DocumentAttachmentNoticeTrigger[]> {
  const { prepared, taskId, emitted, previousSetupText } = options;
  const input = prepared.input;
  const admission =
    options.admission === undefined
      ? await validateDirectHumanTaskRefsInTransaction(tx, prepared, taskId)
      : options.admission;
  await associateWireframeReferencesInTransaction(tx, {
    kind: "author_controlled_wireframe_text",
    markdown: input.normalizedText,
    selectedWireframeRefs: input.selectedWireframeRefs,
    preparedWireframeCitations: admission?.preparedWireframeCitations,
    previousSetupMarkdown: previousSetupText,
    participationOrigin: input.origin,
    taskId,
    actor: { kind: "human", userId: input.userId },
  });
  const retainedSetupText = input.retainedSetupText;
  if (previousSetupText !== undefined && retainedSetupText !== undefined)
    await detachRemovedWireframeReferencesInTransaction(tx, {
      taskId,
      previousMarkdown: previousSetupText,
      nextMarkdown: retainedSetupText,
    });
  if (admission) await applyTaskRefAttachmentsInTransaction(tx, admission);
  return reconcileTargets(
    tx,
    {
      ...input,
      taskId,
      emitted,
      exactNoticeTarget: options.exactNoticeTarget,
      deferNotices: options.deferNotices,
      upgradeReadToEditDocumentIds: options.upgradeReadToEditDocumentIds,
      prepared: prepared.documents ? { ...prepared.documents, taskId } : undefined,
    },
    null,
    retainedSetupText,
  );
}

export interface ReconcileDirectHumanDocumentRefsInput extends AttachDirectHumanDocumentRefsInput {
  /**
   * Full author text before and after the edit. A document referenced in
   * `previousText`, absent from `nextText` and not selected loses only its setup contribution.
   */
  previousText: string;
  nextText: string;
}

/**
 * Resolve and grant every direct human reference under the transaction that
 * owns the task/message mutation. Repeated refs and existing active grants are
 * sticky: the first identity wins and consumption/access do not move.
 */
export async function attachDirectHumanDocumentRefsInTransaction(
  tx: Tx,
  input: AttachDirectHumanDocumentRefsInput,
): Promise<DocumentAttachmentNoticeTrigger[]> {
  return reconcileTargets(tx, input, null);
}

/**
 * The setup-edit form of `attachDirectHumanDocumentRefsInTransaction`: grants
 * the same refs, then revokes attachments whose last ref the edit removed.
 * Grants and revokes take document locks in one sorted pass.
 */
export async function reconcileDirectHumanDocumentRefsInTransaction(
  tx: Tx,
  input: ReconcileDirectHumanDocumentRefsInput,
): Promise<DocumentAttachmentNoticeTrigger[]> {
  return reconcileTargets(tx, input, {
    previousText: input.previousText,
    nextText: input.nextText,
  });
}

function holdsIngressProjectAuthority(tx: Tx, projectId: string): boolean {
  for (let current: Tx | undefined = tx; current; current = getTransactionParent(current)) {
    if (isNormalWorkProjectAuthorityHeld(current, projectId)) return true;
  }
  return false;
}

async function reconcileTargets(
  tx: Tx,
  input: AttachDirectHumanDocumentRefsInput,
  removal: { previousText: string; nextText: string } | null,
  retainedSetupText?: string,
): Promise<DocumentAttachmentNoticeTrigger[]> {
  const parsed = extractDirectHumanDocumentRefs(input);
  const parseText = (normalizedText: string) =>
    extractDirectHumanDocumentRefs({
      kind: "direct_human_message",
      normalizedText,
      urlPolicy: input.urlPolicy,
    });
  const previousRefs = removal ? parseText(removal.previousText) : [];
  if (parsed.length === 0 && previousRefs.length === 0 && retainedSetupText === undefined)
    return [];

  // A preparation for this task whose project this transaction holds FOR SHARE
  // names the current host: the project's account cannot change under that lock.
  const [host] =
    input.prepared?.taskId === input.taskId &&
    isNormalWorkProjectAuthorityHeld(tx, input.prepared.projectId)
      ? [{ accountId: input.prepared.accountId }]
      : await tx
          .select({ accountId: projects.accountId })
          .from(tasks)
          .innerJoin(projects, eq(projects.id, tasks.projectId))
          .where(eq(tasks.id, input.taskId))
          .limit(1);
  if (!host) throw new McpToolError("attachment task not found");

  if (
    input.prepared &&
    (input.prepared.taskId !== input.taskId || input.prepared.accountId !== host.accountId)
  )
    throw new Error("document reference preparation owner changed");
  if (input.prepared?.rejected) input.onRejectedRef?.();
  const granted = input.prepared
    ? new Map(input.prepared.documents.map((target) => [target.documentId, target]))
    : await resolveIngressDocuments(
        tx,
        host.accountId,
        parsed,
        input.unresolvable ?? "throw",
        input.onRejectedRef,
      );
  const targets: ReconcileTarget[] = [...granted.values()].map((target) => ({
    ...target,
    operation: "grant",
  }));
  if (removal && previousRefs.length > 0) {
    const previous = await resolveIngressDocuments(tx, host.accountId, previousRefs, "ignore");
    const kept = await resolveIngressDocuments(
      tx,
      host.accountId,
      parseText(removal.nextText),
      "ignore",
    );
    for (const target of previous.values()) {
      if (granted.has(target.documentId) || kept.has(target.documentId)) continue;
      targets.push({ ...target, operation: "revoke" });
    }
  }
  if (retainedSetupText !== undefined) {
    const persisted = await tx
      .select({
        documentId: taskAttachments.documentId,
        documentProjectId: taskAttachments.sourceProjectId,
      })
      .from(taskAttachments)
      .where(
        and(
          eq(taskAttachments.taskId, input.taskId),
          activeDocumentTaskAttachmentSql(taskAttachments),
          eq(taskAttachments.setup, true),
        ),
      );
    const kept = await resolveIngressDocuments(
      tx,
      host.accountId,
      parseText(retainedSetupText),
      "ignore",
    );
    for (const { documentId, documentProjectId } of persisted) {
      if (!documentId || granted.has(documentId) || kept.has(documentId)) continue;
      targets.push({ documentId, documentProjectId, revisionId: null, operation: "revoke" });
    }
  }
  // A revoke locks its document's project after the task row unless the root
  // prelock already holds it; the text changed since that prelock.
  if (
    targets.some(
      (target) =>
        target.operation === "revoke" &&
        !holdsIngressProjectAuthority(tx, target.documentProjectId),
    )
  )
    throw new NormalWorkPreparationChangedError();
  targets.sort((left, right) =>
    `${left.documentProjectId}:${left.documentId}`.localeCompare(
      `${right.documentProjectId}:${right.documentId}`,
    ),
  );

  const notices: DocumentAttachmentNoticeTrigger[] = [];
  const grantTargets: (ReconcileTarget & { attachmentChanged: boolean })[] = [];
  for (const target of targets) {
    const actor = { userId: input.userId, projectId: target.documentProjectId };
    if (target.operation === "revoke") {
      const revoked = await bestEffortInSavepoint(
        tx,
        "document ingress revoke",
        (sp) =>
          revokeDocumentAttachmentAsHumanInTransaction(
            sp,
            actor,
            { taskId: input.taskId, documentId: target.documentId, setupOnly: true },
            "ignore",
          ),
        { isExpected: isAttachmentIngressRefusal },
      );
      if (revoked.ok && revoked.value?.notice) notices.push(revoked.value.notice);
      continue;
    }
    const grant = async (writer: Tx) => {
      const result = await grantDocumentAttachmentAsHumanInTransaction(
        writer,
        actor,
        {
          taskId: input.taskId,
          documentId: target.documentId,
          ...(target.revisionId === null ? {} : { revisionId: target.revisionId }),
          role: "reference",
          agentAccess: "edit",
        },
        {
          providerSynchronization: input.providerSynchronization,
          origin: removal ? "setup" : input.origin,
        },
      );
      if (
        !result.changed &&
        result.attachment.agentAccess === "read" &&
        input.upgradeReadToEditDocumentIds?.has(target.documentId) === true
      ) {
        // The grant above locked this document and task for the actor.
        const upgraded = await updateDocumentAttachmentAccessAsHumanInTransaction(writer, actor, {
          taskId: input.taskId,
          documentId: target.documentId,
          role: result.attachment.role,
          agentAccess: "edit",
        });
        return { ...result, notice: upgraded.notice };
      }
      return result;
    };
    const settledGrant =
      input.unresolvable === "ignore"
        ? await bestEffortInSavepoint(tx, "document ingress grant", grant, {
            isExpected: isAttachmentIngressRefusal,
          })
        : { ok: true as const, value: await grant(tx) };
    if (!settledGrant.ok) {
      input.onRejectedRef?.();
      continue;
    }
    grantTargets.push({ ...target, attachmentChanged: settledGrant.value.changed });
    if (settledGrant.value.notice !== null) notices.push(settledGrant.value.notice);
  }
  // A mention reads the document's live Canvas before the task sees it.
  await requestCanvasPulls(tx, {
    documentIds: grantTargets.map((target) => target.documentId),
  });
  if (input.documentMention) {
    const originalIds = new Set(input.documentMention.originalDocumentIds);
    const documents = grantTargets.filter((target) => originalIds.has(target.documentId));
    if (documents.length) {
      await providerRegistry
        .adapter(input.documentMention.provider)
        .armHumanDocumentMentions?.(tx, {
          hostTaskId: input.taskId,
          documents,
        });
    }
  }
  if (!input.deferNotices)
    await reserveDocumentAttachmentNoticesInTransaction(
      tx,
      notices,
      input.emitted,
      input.exactNoticeTarget,
    );
  return notices;
}
