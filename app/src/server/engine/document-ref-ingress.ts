import { bestEffortInSavepoint } from "@/server/db/best-effort-savepoint";
import { providerRegistry } from "@/server/integrations/provider-registry";
import { and, eq } from "drizzle-orm";
import { extractWireframeReferences } from "@/lib/wireframe-ref-ingress";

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
  wireframes,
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
  projectAccessSql,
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
import { associateWireframeReferencesInTransaction } from "@/server/engine/wireframe-ref-ingress";
import {
  releaseWireframeSetupParticipation,
  wireframeParticipationSql,
} from "@/server/engine/wireframe-attachments";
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
  },
): Promise<PreparedDirectHumanDocumentRefs> {
  const prepared = await prepareDirectHumanDocumentRefsInTransaction(tx, input);
  const projectIds = [
    prepared.projectId,
    ...prepared.documents.map((document) => document.documentProjectId),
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
  host: { projectId: string; accountId: string; projectSlug?: string };
  /** Omit for fresh creation only; the insert supplies the recipient at admission. */
  taskId?: string;
  userId: string;
  origin?: DocumentAttachmentOrigin;
  /** Both saved fields after the edit, used only to release existing setup claims. */
  retainedSetupFields?: readonly string[];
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
  const { host, taskId, userId, retainedSetupFields, extraTaskIds } = input;
  const parsed = extractDirectHumanTaskRefs(input);
  const retainedSetupRefs =
    retainedSetupFields === undefined
      ? undefined
      : extractDirectHumanTaskRefs({
          kind: "direct_human_message",
          normalizedText: retainedSetupFields,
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
  },
): Promise<DocumentAttachmentNoticeTrigger[]> {
  const { prepared, taskId, emitted } = options;
  const input = prepared.input;
  const admission =
    options.admission === undefined
      ? await validateDirectHumanTaskRefsInTransaction(tx, prepared, taskId)
      : options.admission;
  const wireframeAssociations = await associateWireframeReferencesInTransaction(tx, {
    kind: "author_controlled_wireframe_text",
    markdown: input.normalizedText,
    selectedWireframeRefs: input.selectedWireframeRefs,
    preparedWireframeCitations: admission?.preparedWireframeCitations,
    preparedWireframeCitationsOnly: input.bestEffortLocalWireframes,
    participationOrigin: input.origin,
    taskId,
    actor: { kind: "human", userId: input.userId },
  });
  const retainedSetupFields = input.retainedSetupFields;
  if (retainedSetupFields !== undefined)
    await reconcileWireframeSetupParticipation(tx, {
      hostProjectId: input.host.projectId,
      taskId,
      retainedSetupFields,
      acceptedWireframeIds: wireframeAssociations.map((association) => association.wireframeId),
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
    retainedSetupFields,
  );
}

async function reconcileWireframeSetupParticipation(
  tx: Tx,
  input: {
    hostProjectId: string;
    taskId: string;
    retainedSetupFields: readonly string[];
    acceptedWireframeIds: readonly string[];
  },
): Promise<void> {
  const key = (slug: string, sequence: number) => `${slug}/${String(sequence)}`;
  const retained = new Set(
    extractWireframeReferences({
      kind: "author_controlled_wireframe_text",
      markdown: input.retainedSetupFields,
    }).map((ref) => key(ref.projectSlug, ref.wireframeSequence)),
  );
  const accepted = new Set(input.acceptedWireframeIds);
  // Admission has locked the identities of existing setup rows. Do not look up
  // or lock targets from removed text: the text might never have acquired a pin.
  const persisted = await tx
    .select({ id: wireframes.id, slug: projects.slug, sequence: wireframes.seq })
    .from(taskAttachments)
    .innerJoin(wireframes, eq(wireframes.id, taskAttachments.wireframeId))
    .innerJoin(projects, eq(projects.id, wireframes.projectId))
    .where(
      and(
        eq(taskAttachments.taskId, input.taskId),
        eq(taskAttachments.taskProjectId, input.hostProjectId),
        wireframeParticipationSql(),
        eq(taskAttachments.setup, true),
      ),
    );
  await releaseWireframeSetupParticipation(tx, {
    projectId: input.hostProjectId,
    taskId: input.taskId,
    wireframeIds: persisted
      .filter(({ id, slug, sequence }) => !accepted.has(id) && !retained.has(key(slug, sequence)))
      .map(({ id }) => id),
  });
}

/** Admit direct document grants without changing existing role, access or consumption. */
export async function attachDirectHumanDocumentRefsInTransaction(
  tx: Tx,
  input: AttachDirectHumanDocumentRefsInput,
): Promise<DocumentAttachmentNoticeTrigger[]> {
  return reconcileTargets(tx, input);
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
  retainedSetupFields?: readonly string[],
): Promise<DocumentAttachmentNoticeTrigger[]> {
  const parsed = extractDirectHumanDocumentRefs(input);
  const parseText = (normalizedText: readonly string[]) =>
    extractDirectHumanDocumentRefs({
      kind: "direct_human_message",
      normalizedText,
      urlPolicy: input.urlPolicy,
    });
  if (parsed.length === 0 && retainedSetupFields === undefined) return [];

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
  if (retainedSetupFields !== undefined) {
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
          // Source project teardown releases rows that setup discovery excludes.
          projectAccessSql(taskAttachments.sourceProjectId),
        ),
      );
    const kept = await resolveIngressDocuments(
      tx,
      host.accountId,
      parseText(retainedSetupFields),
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
          origin: input.origin,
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
