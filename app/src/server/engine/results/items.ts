import { activeDocumentTaskAttachmentSql } from "@/server/db/task-attachment-rows";
import { loadChildAdmissionsForParent } from "../child-admissions";
import {
  projectLinkedChildResultItems,
  resultItemChildAdmissionId,
} from "./linked-child-projection";
import { lockDocumentBindingAuthorities } from "@/server/integrations/provider-sync-storage";
import { formatGoalDocumentPublicationRefusal } from "@/server/engine/messages/goal-documents";
import { admitsGoalDocumentPublicationRepair } from "./goal-document-repair";
import {
  resolveEffectiveDocumentAttachment,
  resolveEffectiveDocumentAttachments,
} from "@/server/engine/document-effective-attachments";
import {
  assertGoalBaseCurrent,
  hasGoalCreateHeadAuthority,
  goalDocumentTipRef,
  loadGoalDocumentTip,
  revalidateDocumentGoalContext,
  resolveDocumentGoalContext,
} from "@/server/engine/goal-document-staging";
import { goalDocumentHeads } from "@/server/db/schema";
import { and, asc, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { JsonValue } from "@/lib/json-value";
import { NON_DELIVERABLE_ARTIFACT_TYPES } from "@/lib/artifact-view";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import {
  artifacts,
  documentBindings,
  documentObservations,
  documentProposals,
  documentRevisions,
  documents,
  integrationActionReceipts,
  resultAttempts,
  resultItems,
  taskAttachments,
  taskResults,
  tasks,
  projects,
  taskStates,
  type ResultItemRole,
  type ResultItemType,
} from "@/server/db/schema";
import {
  formatDocumentProposalRef,
  formatDocumentRef,
  formatDocumentRevisionRef,
  formatObservationRef,
  formatResultRef,
  formatTaskRef,
  parseDocumentTaskRefSource,
  parseUncRef,
} from "@/lib/unc-ref";
import { McpToolError } from "@/server/engine/delivery";
import {
  formatResultCarriedDocumentBlocked,
  formatResultCarriedItemRefused,
  formatResultExcludeError,
  formatResultIncludeError,
  formatResultIncludeUnreadRevisionError,
} from "@/server/engine/messages";
import type { RepositoryResultObservation, ResultPolicy } from "./types";
import { GOAL_TIP_RESUBMIT_NEXT_STEP, staleDocumentProposalBaseMessage } from "./document-repair";
import { currentResultItemDisplayMetadata, loadResultItemRefs } from "./item-refs";

export type ResultItemInsert = typeof resultItems.$inferInsert;

interface ResolvedExplicitItem {
  item: ResultItemInsert;
  documentId: string;
  documentRef: string;
  sourceRef: string;
  sourceKind: "proposal" | "evidence";
}

/**
 * `refData` keys whose value is a whole document rather than a reference.
 *
 * The snapshot exists so a reader can RECOGNISE the artifact; `artifactId` is
 * what it fetches with. Carrying the content too made every Result grow with the
 * size of the work it describes — a commit's `changedFiles` is the entire diff —
 * and both payloads that embed these items are byte-capped, so past a certain
 * diff the Result and its validation assignment simply stop being deliverable.
 * Everything small stays: the UI builds an artifact's open-link from
 * `refData.url` / `.href`, and the goal bridge shows `branch` and `sha`.
 */
const HEAVY_ARTIFACT_REF_KEYS: ReadonlySet<string> = new Set([
  "changedFiles",
  "old_content",
  "new_content",
]);

function lightArtifactRefData(refData: JsonValue): JsonValue {
  if (typeof refData !== "object" || refData === null || Array.isArray(refData)) return refData;
  return Object.fromEntries(
    Object.entries(refData).filter(([key]) => !HEAVY_ARTIFACT_REF_KEYS.has(key)),
  );
}

function baseItem(input: {
  projectId: string;
  attemptId: string;
  position: number;
  type: ResultItemType;
  role: ResultItemRole;
  title: string;
  displayMetadata?: Record<string, JsonValue>;
}): Pick<
  ResultItemInsert,
  | "id"
  | "projectId"
  | "attemptId"
  | "position"
  | "registeredType"
  | "role"
  | "title"
  | "displayMetadata"
> {
  return {
    id: ulid(),
    projectId: input.projectId,
    attemptId: input.attemptId,
    position: input.position,
    registeredType: input.type,
    role: input.role,
    title: input.title,
    displayMetadata: input.displayMetadata ?? {},
  };
}

/**
 * The frozen diff base of a `document_revision` item, in rule order:
 * 1. the same document's revision in this task's newest accepted Result, from
 *    a revision item or from an applied proposal item;
 * 2. the active attachment's first consumed revision;
 * 3. null, the task created the document.
 *
 * Runs inside the submission transaction. The task row is held FOR NO KEY UPDATE, so
 * no Result of this task is accepted meanwhile, and the document is held FOR
 * SHARE. A first consumed revision never changes.
 */
async function deriveRevisionItemBase(
  db: AppDb,
  input: { projectId: string; taskId: string; documentId: string },
): Promise<string | null> {
  const [accepted] = await db
    .select({
      revisionId: sql<string>`coalesce(${resultItems.documentRevisionId}, ${documentProposals.appliedRevisionId})`,
    })
    .from(taskResults)
    .innerJoin(
      resultAttempts,
      and(
        eq(resultAttempts.id, taskResults.currentAttemptId),
        eq(resultAttempts.state, "accepted"),
      ),
    )
    .innerJoin(
      resultItems,
      and(
        eq(resultItems.attemptId, resultAttempts.id),
        eq(resultItems.documentId, input.documentId),
      ),
    )
    .leftJoin(
      documentProposals,
      and(
        eq(documentProposals.documentId, resultItems.documentId),
        eq(documentProposals.id, resultItems.documentProposalId),
        eq(documentProposals.state, "applied"),
        isNotNull(documentProposals.appliedRevisionId),
      ),
    )
    .where(
      and(
        eq(taskResults.projectId, input.projectId),
        eq(taskResults.taskId, input.taskId),
        eq(taskResults.state, "accepted"),
        or(
          and(
            eq(resultItems.registeredType, "document_revision"),
            isNotNull(resultItems.documentRevisionId),
          ),
          and(eq(resultItems.registeredType, "document_proposal"), isNotNull(documentProposals.id)),
        ),
      ),
    )
    // An applied proposal lands after every revision the same attempt included.
    .orderBy(
      desc(taskResults.number),
      desc(sql`${resultItems.registeredType} = 'document_proposal'`),
      desc(resultItems.position),
    )
    .limit(1);
  let baseId: string | null = accepted?.revisionId ?? null;
  if (baseId === null) {
    const [attachment] = await db
      .select({ firstConsumedRevisionId: taskAttachments.firstConsumedRevisionId })
      .from(taskAttachments)
      .where(
        and(
          eq(taskAttachments.taskProjectId, input.projectId),
          eq(taskAttachments.taskId, input.taskId),
          eq(taskAttachments.documentId, input.documentId),
          activeDocumentTaskAttachmentSql(taskAttachments),
        ),
      )
      .limit(1);
    baseId = attachment?.firstConsumedRevisionId ?? null;
  }
  if (baseId === null) return null;
  const [base] = await db
    .select({ id: documentRevisions.id })
    .from(documentRevisions)
    .where(
      and(eq(documentRevisions.documentId, input.documentId), eq(documentRevisions.id, baseId)),
    )
    .limit(1);
  if (!base) throw new McpToolError("Result document revision base is unavailable");
  return base.id;
}

/**
 * Callers establish provider authority before taking task ownership. Under
 * that fence, Result inputs reacquire their exact authority gates, then lock
 * bindings and documents in id order. Writers lock a binding
 * before its document (Canvas document lock order), so a gate that took a
 * document first and a binding later would deadlock against them.
 *
 * Bindings are `bindingIds` plus every binding attached to a document in
 * `update` mode: applying a proposal to a bound document reads its binding FOR
 * UPDATE during confirmation in the same transaction. All bindings take UPDATE
 * upfront to avoid lock upgrades. Documents in
 * `update` mode are FOR UPDATE, because acceptance writes them and two
 * transactions upgrading a SHARE lock would deadlock; the rest are FOR SHARE.
 */
export async function lockResultInputRows(
  db: AppDb | Tx,
  input: {
    bindingIds: Iterable<string>;
    documentModes: ReadonlyMap<string, "update" | "share">;
    /** A prelocked acceptance checks this fresh set before it can acquire any input lock. */
    assertDiscoveredBindings?: (ids: ReadonlySet<string>) => void;
  },
): Promise<void> {
  const bindingIds = new Set(input.bindingIds);
  const updatedDocumentIds = [...input.documentModes]
    .filter(([, mode]) => mode === "update")
    .map(([id]) => id);
  if (updatedDocumentIds.length > 0) {
    const attached = await db
      .select({ id: documentBindings.id })
      .from(documentBindings)
      .where(inArray(documentBindings.documentId, updatedDocumentIds));
    for (const row of attached) bindingIds.add(row.id);
  }
  input.assertDiscoveredBindings?.(bindingIds);
  if (bindingIds.size > 0) {
    await lockDocumentBindingAuthorities(db, [...bindingIds]);
    await db
      .select({ id: documentBindings.id })
      .from(documentBindings)
      .where(inArray(documentBindings.id, [...bindingIds]))
      .orderBy(asc(documentBindings.id))
      .for("update");
  }
  for (const id of [...input.documentModes.keys()].sort()) {
    await db
      .select({ id: documents.id })
      .from(documents)
      .where(eq(documents.id, id))
      .for(input.documentModes.get(id) === "update" ? "update" : "share");
  }
}

/** Submission's provider prefix, before validator or task ownership. Discovery is not admission. */
export async function prelockResultSubmissionProviderAuthority(
  db: AppDb | Tx,
  input: { projectId: string; taskId: string; refs: readonly string[] },
): Promise<void> {
  if ("$client" in db)
    return db.transaction((tx) => prelockResultSubmissionProviderAuthority(tx, input));
  const [project] = await db
    .select({ slug: projects.slug, accountId: projects.accountId })
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .limit(1);
  if (!project) return;
  const prior = await db
    .select({ documentId: resultItems.documentId })
    .from(taskResults)
    .innerJoin(resultItems, eq(resultItems.attemptId, taskResults.currentAttemptId))
    .where(eq(taskResults.taskId, input.taskId));
  const priorDocumentIds = prior.flatMap((row) =>
    row.documentId === null ? [] : [row.documentId],
  );
  await lockExplicitItemInputs(
    db,
    {
      projectId: input.projectId,
      taskId: input.taskId,
      projectSlug: project.slug,
      accountId: project.accountId,
      refs: input.refs,
      authorityDocumentIds: priorDocumentIds,
    },
    true,
  );
}

/**
 * Locks the bindings and documents behind explicit Result refs through
 * `lockResultInputRows` before any current-revision or current-observation
 * check reads them.
 *
 * A writer that advances a document or binding takes FOR UPDATE on that row and
 * drains its invalidation intent after commit. The drain only finds attempts
 * with a committed item, so the writer must wait for this submission to commit.
 * A proposal ref's document is locked FOR UPDATE, as in the acceptance gate
 * (`lockFrozenResultInputCursors`), because auto-accept runs that gate in the
 * submit transaction. Ids are resolved first without locks: a document's
 * (project, seq) and an observation's binding never change. Unresolvable refs
 * are skipped here and rejected by the resolver.
 */
async function lockExplicitItemInputs(
  db: AppDb | Tx,
  input: {
    projectId: string;
    projectSlug: string;
    accountId: string;
    taskId: string;
    refs: readonly string[];
    authorityDocumentIds?: readonly string[];
  },
  authorityOnly = false,
): Promise<void> {
  const documentModes = new Map<string, "update" | "share">();
  const bindingIds = new Set<string>();
  for (const id of input.authorityDocumentIds ?? []) documentModes.set(id, "share");
  for (const rawRef of input.refs) {
    const ref = parseDocumentTaskRefSource(rawRef) ?? parseUncRef(rawRef);
    if (!ref) continue;
    if (ref.kind === "documentProposal") {
      const [row] = await db
        .select({ id: documents.id })
        .from(documents)
        .innerJoin(projects, eq(projects.id, documents.projectId))
        .where(
          and(
            eq(projects.slug, ref.projectSlug),
            eq(projects.accountId, input.accountId),
            eq(documents.seq, ref.documentSequence),
          ),
        )
        .limit(1);
      if (row) documentModes.set(row.id, "update");
      continue;
    }
    if (ref.projectSlug !== input.projectSlug) continue;
    if (ref.kind === "documentRevision") {
      const [row] = await db
        .select({ id: documents.id })
        .from(documents)
        .where(
          and(eq(documents.projectId, input.projectId), eq(documents.seq, ref.documentSequence)),
        )
        .limit(1);
      if (row && !documentModes.has(row.id)) documentModes.set(row.id, "share");
      continue;
    }
    if (ref.kind !== "observation") continue;
    const [row] = await db
      .select({
        documentId: documentObservations.documentId,
        bindingId: documentObservations.bindingId,
      })
      .from(documentObservations)
      .where(
        and(
          eq(documentObservations.projectId, input.projectId),
          eq(documentObservations.number, ref.observationSequence),
        ),
      )
      .limit(1);
    if (!row) continue;
    if (!documentModes.has(row.documentId)) documentModes.set(row.documentId, "share");
    bindingIds.add(row.bindingId);
  }
  if (authorityOnly) {
    const documentIds = [...documentModes.keys()];
    if (documentIds.length > 0) {
      const attached = await db
        .select({ id: documentBindings.id })
        .from(documentBindings)
        .where(inArray(documentBindings.documentId, documentIds));
      for (const row of attached) bindingIds.add(row.id);
    }
    await lockDocumentBindingAuthorities(db, [...bindingIds]);
    return;
  }
  const goal = await resolveDocumentGoalContext(db, input.taskId);
  await lockResultInputRows(db, { bindingIds, documentModes });
  const ids = [...documentModes.keys()].sort();
  await resolveEffectiveDocumentAttachments(db, {
    taskId: input.taskId,
    documentIds: ids,
    lock: true,
  });
  if (goal && ids.length > 0)
    await db
      .select({ id: goalDocumentHeads.id })
      .from(goalDocumentHeads)
      .where(
        and(
          eq(goalDocumentHeads.goalTaskId, goal.goalTaskId),
          inArray(goalDocumentHeads.documentId, ids),
          eq(goalDocumentHeads.state, "pending"),
        ),
      )
      .orderBy(asc(goalDocumentHeads.documentId))
      .for("share");
  await revalidateDocumentGoalContext(db, input.taskId, goal);
}

async function resolveExplicitItems(
  db: AppDb,
  input: {
    projectId: string;
    taskId: string;
    attemptId: string;
    refs: readonly string[];
    startPosition: number;
    projectSlug: string;
    accountId: string;
    expectedCycle: number;
    /** Refs carried from the previous attempt, with that attempt's number. */
    carried: ReadonlyMap<string, number>;
    /** Proposals the previous attempt froze, which may predate this cycle. */
    previousAttemptProposalIds: ReadonlySet<string>;
  },
): Promise<ResultItemInsert[]> {
  await lockExplicitItemInputs(db, input);
  const resolved: ResolvedExplicitItem[] = [];
  let currentRef: string | null = null;
  try {
    for (const [index, rawRef] of input.refs.entries()) {
      currentRef = rawRef;
      await resolveExplicitItem(db, input, rawRef, input.startPosition + index, resolved);
    }
  } catch (error) {
    const attemptNumber = currentRef === null ? undefined : input.carried.get(currentRef);
    if (
      currentRef !== null &&
      attemptNumber !== undefined &&
      error instanceof McpToolError &&
      !error.failure
    ) {
      throw new McpToolError(
        formatResultCarriedItemRefused({ ref: currentRef, attemptNumber, reason: error.message }),
      );
    }
    throw error;
  }
  return checkExplicitItemCombinations(resolved);
}

async function resolveExplicitItem(
  db: AppDb,
  input: {
    projectId: string;
    taskId: string;
    attemptId: string;
    projectSlug: string;
    accountId: string;
    expectedCycle: number;
    previousAttemptProposalIds: ReadonlySet<string>;
  },
  rawRef: string,
  position: number,
  resolved: ResolvedExplicitItem[],
): Promise<void> {
  const documentSource = parseDocumentTaskRefSource(rawRef);
  const ref = documentSource ?? parseUncRef(rawRef);
  if (!ref) {
    throw new McpToolError(formatResultIncludeError("invalid_ref", rawRef));
  }
  if (ref.kind === "documentProposal") {
    const [row] = await db
      .select({
        proposal: documentProposals,
        document: documents,
        projectSlug: projects.slug,
        documentAccountId: projects.accountId,
      })
      .from(documentProposals)
      .innerJoin(
        documents,
        and(
          eq(documents.id, documentProposals.documentId),
          eq(documents.projectId, documentProposals.documentProjectId),
        ),
      )
      .innerJoin(projects, eq(projects.id, documents.projectId))
      .where(
        and(
          eq(projects.slug, ref.projectSlug),
          eq(projects.accountId, input.accountId),
          eq(documents.seq, ref.documentSequence),
          eq(documentProposals.number, ref.proposal),
        ),
      )
      .limit(1)
      // The proposal and document rows only: the submission holds its task
      // row already, and quota policy holds a project while it waits on task
      // rows, so a project lock here would close a cycle with it.
      .for("share", { of: [documentProposals, documents] });
    if (!row || row.documentAccountId !== input.accountId) {
      throw new McpToolError(`Result document proposal not found: ${rawRef}`);
    }
    const proposal = row.proposal;
    if (
      proposal.accountId !== input.accountId ||
      proposal.taskProjectId !== input.projectId ||
      proposal.taskId !== input.taskId ||
      // An earlier cycle's proposal is admitted only when the replaced attempt
      // froze it: a post-merge repair cycle carries the merged attempt's documents.
      (proposal.taskCycle !== input.expectedCycle &&
        !input.previousAttemptProposalIds.has(proposal.id))
    ) {
      throw new McpToolError(`document proposal is unrelated to this task cycle: ${rawRef}`);
    }
    if (proposal.state !== "pending") {
      throw new McpToolError(`document proposal is not pending: ${rawRef}`);
    }
    // Only a submitted or accepted attempt owns its proposal. A changes_requested,
    // invalidated or cancelled attempt can never be accepted, so its pending
    // proposal can go into the replacement attempt.
    const [priorResultItem] = await db
      .select({ id: resultItems.id })
      .from(resultItems)
      .innerJoin(resultAttempts, eq(resultAttempts.id, resultItems.attemptId))
      .where(
        and(
          eq(resultItems.documentProposalId, proposal.id),
          inArray(resultAttempts.state, ["submitted", "accepted"]),
        ),
      )
      .limit(1)
      .for("share", { of: resultItems });
    if (priorResultItem) {
      throw new McpToolError(`document proposal already belongs to a Result attempt: ${rawRef}`);
    }

    let baseVersion: number | null = null;
    if (proposal.baseRevisionId !== null) {
      const [base] = await db
        .select({ version: documentRevisions.version })
        .from(documentRevisions)
        .where(
          and(
            eq(documentRevisions.documentId, row.document.id),
            eq(documentRevisions.id, proposal.baseRevisionId),
          ),
        )
        .limit(1);
      if (!base) {
        throw new McpToolError(`document proposal base revision is unavailable: ${rawRef}`);
      }
      baseVersion = base.version;
    }
    if (baseVersion !== ref.baseRevision) {
      throw new McpToolError(`document proposal ref does not match its committed base: ${rawRef}`);
    }
    if (
      (proposal.baseRevisionId === null && row.document.state !== "reserved") ||
      (proposal.baseRevisionId !== null && row.document.state !== "live")
    ) {
      throw new McpToolError(`document proposal source is unavailable: ${rawRef}`);
    }
    const goal = await resolveDocumentGoalContext(db, input.taskId);
    const tip = goal ? await loadGoalDocumentTip(db, goal, row.document.id) : null;
    if (goal) {
      try {
        const repair = await admitsGoalDocumentPublicationRepair(db, {
          taskId: input.taskId,
          head: tip?.head ?? null,
          document: row.document,
          baseRevisionId: proposal.baseRevisionId,
          baseProposalId: proposal.baseProposalId,
        });
        if (!repair) {
          if (tip && proposal.baseRevisionId !== tip.proposal.baseRevisionId)
            throw new McpToolError(formatGoalDocumentPublicationRefusal("base"));
          assertGoalBaseCurrent(proposal, tip?.head ?? null, row.document);
        }
      } catch {
        throw new McpToolError(
          staleDocumentProposalBaseMessage({
            ref: rawRef,
            documentRef: formatDocumentRef(row.projectSlug, row.document.seq),
            baseVersion,
            currentVersion: row.document.version,
            goalTipProposalRef: tip
              ? await goalDocumentTipRef(db, tip, row.projectSlug, row.document.seq)
              : undefined,
            nextStep: GOAL_TIP_RESUBMIT_NEXT_STEP,
          }),
        );
      }
    } else {
      // `lockExplicitItemInputs` holds this document FOR UPDATE, so the
      // current revision cannot move before the attempt commits.
      if (
        proposal.baseRevisionId !== null &&
        row.document.currentRevisionId !== proposal.baseRevisionId
      ) {
        throw new McpToolError(
          `document proposal ${staleDocumentProposalBaseMessage({
            ref: rawRef,
            documentRef: formatDocumentRef(row.projectSlug, row.document.seq),
            baseVersion,
            currentVersion: row.document.version,
            nextStep:
              "apply your change to the current revision with `doc update`, then submit the Result with the new proposal.",
          })}`,
        );
      }
    }

    const ownsTaskDocument =
      (row.document.projectId === input.projectId &&
        row.document.placement === "task" &&
        row.document.sourceTaskId === input.taskId) ||
      (await hasGoalCreateHeadAuthority(db, input.taskId, row.document));
    const editAttachment = ownsTaskDocument
      ? null
      : await resolveEffectiveDocumentAttachment(db, {
          taskId: input.taskId,
          documentId: row.document.id,
          lock: true,
        });
    if (!ownsTaskDocument && editAttachment?.agentAccess !== "edit") {
      throw new McpToolError(
        `document is read-only for this task; an active edit grant is required: ${rawRef}`,
      );
    }

    const canonicalRef = formatDocumentProposalRef(
      row.projectSlug,
      row.document.seq,
      proposal.number,
      baseVersion,
    );
    resolved.push({
      item: {
        ...baseItem({
          projectId: input.projectId,
          attemptId: input.attemptId,
          position,
          type: "document_proposal",
          role: "primary",
          title: proposal.title,
          displayMetadata: {
            ref: canonicalRef,
            contentHash: proposal.contentHash,
            baseProposalId: proposal.baseProposalId,
          },
        }),
        documentId: row.document.id,
        documentProposalId: proposal.id,
      },
      documentId: row.document.id,
      documentRef: formatDocumentRef(row.projectSlug, row.document.seq),
      sourceRef: canonicalRef,
      sourceKind: "proposal",
    });
    return;
  }
  if (ref.projectSlug !== input.projectSlug) {
    throw new McpToolError(formatResultIncludeError("invalid_ref", rawRef));
  }
  if (ref.kind === "documentRevision") {
    const [doc] = await db
      .select()
      .from(documents)
      .where(
        and(
          eq(documents.projectId, input.projectId),
          eq(documents.seq, ref.documentSequence),
          eq(documents.state, "live"),
        ),
      )
      .limit(1);
    if (!doc) throw new McpToolError(formatResultIncludeError("document_not_found", rawRef));
    const [revisionRow] = await db
      .select({
        revision: documentRevisions,
        canonicalMarkdown: sql<string | null>`${documentRevisions.canonicalMarkdown}`,
      })
      .from(documentRevisions)
      .where(
        and(
          eq(documentRevisions.projectId, input.projectId),
          eq(documentRevisions.documentId, doc.id),
          eq(documentRevisions.version, ref.revision),
        ),
      )
      .limit(1);
    if (
      !revisionRow ||
      doc.currentRevisionId !== revisionRow.revision.id ||
      doc.version !== ref.revision
    ) {
      throw new McpToolError(formatResultIncludeError("stale_document_revision", rawRef));
    }
    if (revisionRow.canonicalMarkdown === null) {
      throw new McpToolError(formatResultIncludeError("document_content_missing", rawRef));
    }
    const revision = revisionRow.revision;
    const attachment = await resolveEffectiveDocumentAttachment(db, {
      taskId: input.taskId,
      documentId: doc.id,
      lock: true,
    });
    if (
      doc.taskId !== input.taskId &&
      doc.sourceTaskId !== input.taskId &&
      doc.managerTaskId !== input.taskId
    ) {
      if (!attachment) {
        throw new McpToolError(formatResultIncludeError("document_unrelated", rawRef));
      }
      if (!attachment.grants.some((grant) => grant.consumedRevisionId === revision.id)) {
        const consumed = attachment.own ?? attachment.goal;
        const [consumedRevision] = await db
          .select({ version: documentRevisions.version })
          .from(documentRevisions)
          .where(eq(documentRevisions.id, consumed?.consumedRevisionId ?? ""))
          .limit(1);
        if (!consumedRevision) {
          throw new McpToolError(formatResultIncludeError("document_unrelated", rawRef));
        }
        throw new McpToolError(
          formatResultIncludeUnreadRevisionError(
            rawRef,
            formatDocumentRevisionRef(input.projectSlug, doc.seq, consumedRevision.version),
          ),
        );
      }
    }
    // Evidence freezes the child's item; it never advances an inherited grant's consumption.
    const canonicalRef = formatDocumentRevisionRef(input.projectSlug, doc.seq, revision.version);
    resolved.push({
      item: {
        ...baseItem({
          projectId: input.projectId,
          attemptId: input.attemptId,
          position,
          type: "document_revision",
          role: "primary",
          title: revision.title,
          displayMetadata: {
            document: canonicalRef,
            version: revision.version,
            contentHash: revision.contentHash,
          },
        }),
        documentId: doc.id,
        documentRevisionId: revision.id,
        baseDocumentRevisionId: await deriveRevisionItemBase(db, {
          projectId: input.projectId,
          taskId: input.taskId,
          documentId: doc.id,
        }),
      },
      documentId: doc.id,
      documentRef: formatDocumentRef(input.projectSlug, doc.seq),
      sourceRef: canonicalRef,
      sourceKind: "evidence",
    });
    return;
  }

  if (ref.kind !== "observation") {
    throw new McpToolError(formatResultIncludeError("unknown_ref_type", rawRef));
  }
  const [observation] = await db
    .select({
      observation: documentObservations,
      binding: documentBindings,
      document: documents,
      revision: documentRevisions,
      canonicalMarkdown: sql<string | null>`${documentRevisions.canonicalMarkdown}`,
    })
    .from(documentObservations)
    .innerJoin(
      documentBindings,
      and(
        eq(documentBindings.projectId, documentObservations.projectId),
        eq(documentBindings.id, documentObservations.bindingId),
      ),
    )
    .innerJoin(documents, eq(documents.id, documentObservations.documentId))
    .innerJoin(documentRevisions, eq(documentRevisions.id, documentObservations.documentRevisionId))
    .where(
      and(
        eq(documentObservations.projectId, input.projectId),
        eq(documentObservations.number, ref.observationSequence),
        eq(documents.state, "live"),
      ),
    )
    .limit(1);
  if (!observation) {
    throw new McpToolError(formatResultIncludeError("observation_not_found", rawRef));
  }
  if (observation.canonicalMarkdown === null) {
    throw new McpToolError(formatResultIncludeError("observation_content_missing", rawRef));
  }
  if (
    observation.binding.currentObservationId !== observation.observation.id ||
    observation.binding.state !== "live" ||
    observation.observation.availability !== "available" ||
    observation.observation.verifiedCurrentAt === null
  ) {
    throw new McpToolError(formatResultIncludeError("stale_observation", rawRef));
  }
  const attachment = await resolveEffectiveDocumentAttachment(db, {
    taskId: input.taskId,
    documentId: observation.document.id,
    lock: true,
  });
  if (
    observation.document.taskId !== input.taskId &&
    observation.document.sourceTaskId !== input.taskId &&
    !attachment
  ) {
    throw new McpToolError(formatResultIncludeError("observation_unrelated", rawRef));
  }
  if (
    attachment &&
    !attachment.grants.some(
      (grant) => grant.consumedRevisionId === observation.observation.documentRevisionId,
    )
  ) {
    throw new McpToolError(formatResultIncludeError("observation_revision_unauthorized", rawRef));
  }
  if (observation.document.title === null) {
    throw new McpToolError(formatResultIncludeError("observation_not_found", rawRef));
  }
  const canonicalRef = formatObservationRef(
    input.projectSlug,
    ref.provider,
    observation.observation.number,
  );
  resolved.push({
    item: {
      ...baseItem({
        projectId: input.projectId,
        attemptId: input.attemptId,
        position,
        type: "provider_observation",
        role: "primary",
        title: observation.document.title,
        displayMetadata: {
          observation: canonicalRef,
          providerRevisionToken: observation.observation.providerRevisionToken,
          observedAt: observation.observation.observedAt.toISOString(),
        },
      }),
      documentId: observation.document.id,
      providerObservationId: observation.observation.id,
    },
    documentId: observation.document.id,
    documentRef: formatDocumentRef(input.projectSlug, observation.document.seq),
    sourceRef: canonicalRef,
    sourceKind: "evidence",
  });
}

function checkExplicitItemCombinations(resolved: ResolvedExplicitItem[]): ResultItemInsert[] {
  const sourcesByDocument = new Map<string, ResolvedExplicitItem[]>();
  for (const source of resolved) {
    const sources = sourcesByDocument.get(source.documentId) ?? [];
    sources.push(source);
    sourcesByDocument.set(source.documentId, sources);
  }
  for (const sources of sourcesByDocument.values()) {
    const proposals = sources.filter((source) => source.sourceKind === "proposal");
    if (proposals.length > 1) {
      const documentRef = proposals[0]?.documentRef;
      if (!documentRef) throw new Error("resolved proposal has no document ref");
      throw new McpToolError(
        `Result includes more than one proposal for ${documentRef}. Include exactly one proposal per document.`,
      );
    }
    const proposal = proposals[0];
    const evidence = sources.find((source) => source.sourceKind === "evidence");
    if (proposal && evidence) {
      throw new McpToolError(
        `Result includes proposal ${proposal.sourceRef} and ${evidence.sourceRef} for the same document ${proposal.documentRef}. A document proposal cannot be combined with committed evidence for that document.`,
      );
    }
  }
  return resolved.map((source) => source.item);
}

/**
 * The document a ref names, for coverage and exclusion matching: a document,
 * revision or proposal ref by project slug and document sequence within the
 * account, a provider observation by its number when the ref's project slug is
 * this project's. Null when the ref names no document; the resolver reports
 * invalid include refs itself.
 */
async function documentIdForRef(
  db: AppDb,
  input: { projectId: string; accountId: string },
  rawRef: string,
): Promise<string | null> {
  const ref = parseDocumentTaskRefSource(rawRef) ?? parseUncRef(rawRef);
  if (!ref) return null;
  if (
    ref.kind === "document" ||
    ref.kind === "documentRevision" ||
    ref.kind === "documentProposal"
  ) {
    const [row] = await db
      .select({ id: documents.id })
      .from(documents)
      .innerJoin(projects, eq(projects.id, documents.projectId))
      .where(
        and(
          eq(projects.slug, ref.projectSlug),
          eq(projects.accountId, input.accountId),
          eq(documents.seq, ref.documentSequence),
        ),
      )
      .limit(1);
    return row?.id ?? null;
  }
  if (ref.kind !== "observation") return null;
  const [row] = await db
    .select({ documentId: documentObservations.documentId })
    .from(documentObservations)
    .innerJoin(projects, eq(projects.id, documentObservations.projectId))
    .where(
      and(
        eq(documentObservations.projectId, input.projectId),
        eq(projects.slug, ref.projectSlug),
        eq(documentObservations.number, ref.observationSequence),
      ),
    )
    .limit(1);
  return row?.documentId ?? null;
}

/** The attempt a resubmission replaces. Its documents carry forward. */
export interface PreviousResultAttempt {
  id: string;
  attemptNumber: number;
  /** Proposals a recorded document repair requires the resubmission to replace. */
  repairUnresolvedProposalIds: readonly string[];
}

/** A document the previous attempt carried, which the resubmission must account for. */
interface DocumentObligation {
  /** Null once the document is deleted; the frozen refs still name it. */
  documentId: string | null;
  documentRef: string;
  /** Frozen canonical refs of the previous attempt's items for this document. */
  sourceRefs: string[];
  /** A non-pending proposal blocks carrying; the document needs a fresh ref or an exclusion. */
  blocked: { sourceRef: string; proposalId: string | null; proposalState: string } | null;
}

const DOCUMENT_ITEM_TYPES = [
  "document_proposal",
  "document_revision",
  "provider_observation",
] as const;

/** The key of a document item's navigation ref in its display metadata. */
function documentItemRefKey(type: ResultItemType): string {
  if (type === "document_proposal") return "ref";
  return type === "document_revision" ? "document" : "observation";
}

/**
 * The document ref a frozen item ref names: the document of a document,
 * revision or proposal ref, or the ref itself.
 */
function frozenDocumentRef(ref: string): string {
  const parsed = parseDocumentTaskRefSource(ref) ?? parseUncRef(ref);
  return parsed?.kind === "document" ||
    parsed?.kind === "documentRevision" ||
    parsed?.kind === "documentProposal"
    ? formatDocumentRef(parsed.projectSlug, parsed.documentSequence)
    : ref;
}

/**
 * Every document with an item in the previous attempt, except one whose
 * proposal is applied: that document is done, and a document repair must not
 * resend it. A deleted document stays an obligation under its frozen ref, so
 * the resubmission excludes it explicitly. Also returns every proposal the
 * attempt froze, whatever its state.
 */
async function loadDocumentObligations(
  db: AppDb,
  previousAttemptId: string,
): Promise<{ obligations: DocumentObligation[]; frozenProposalIds: Set<string> }> {
  const rows = await db
    .select({
      documentId: resultItems.documentId,
      registeredType: resultItems.registeredType,
      displayMetadata: resultItems.displayMetadata,
      documentRevisionId: resultItems.documentRevisionId,
      baseDocumentRevisionId: resultItems.baseDocumentRevisionId,
      documentProposalId: resultItems.documentProposalId,
      providerObservationId: resultItems.providerObservationId,
      directTaskId: resultItems.directTaskId,
      acceptedResultId: resultItems.acceptedResultId,
      proposalState: documentProposals.state,
      documentSeq: documents.seq,
      documentProjectSlug: projects.slug,
    })
    .from(resultItems)
    .leftJoin(documents, eq(documents.id, resultItems.documentId))
    .leftJoin(projects, eq(projects.id, documents.projectId))
    .leftJoin(documentProposals, eq(documentProposals.id, resultItems.documentProposalId))
    .where(
      and(
        eq(resultItems.attemptId, previousAttemptId),
        inArray(resultItems.registeredType, [...DOCUMENT_ITEM_TYPES]),
      ),
    )
    .orderBy(asc(resultItems.position));
  // Refs rebuilt from ids name the current project slugs, so a project renamed
  // between attempts still carries.
  const refs = await loadResultItemRefs(db, rows);
  const obligations = new Map<string, DocumentObligation>();
  const frozenProposalIds = new Set<string>();
  for (const row of rows) {
    if (row.registeredType === "document_proposal" && row.documentProposalId !== null) {
      frozenProposalIds.add(row.documentProposalId);
    }
    if (row.proposalState === "applied") continue;
    const ref = currentResultItemDisplayMetadata(row, refs)[documentItemRefKey(row.registeredType)];
    const sourceRef = typeof ref === "string" ? ref : null;
    if (row.documentId === null || row.documentSeq === null || row.documentProjectSlug === null) {
      // The source is deleted. An item that froze no ref names nothing to exclude.
      if (sourceRef === null) continue;
      const documentRef = frozenDocumentRef(sourceRef);
      const key = `deleted:${documentRef}`;
      const obligation = obligations.get(key) ?? {
        documentId: null,
        documentRef,
        sourceRefs: [],
        blocked: { sourceRef, proposalId: null, proposalState: "deleted" },
      };
      obligation.sourceRefs.push(sourceRef);
      obligations.set(key, obligation);
      continue;
    }
    const obligation = obligations.get(row.documentId) ?? {
      documentId: row.documentId,
      documentRef: formatDocumentRef(row.documentProjectSlug, row.documentSeq),
      sourceRefs: [],
      blocked: null,
    };
    if (sourceRef === null) {
      obligation.blocked ??= {
        sourceRef: "(ref unavailable)",
        proposalId: row.documentProposalId,
        proposalState: "unavailable",
      };
    } else {
      obligation.sourceRefs.push(sourceRef);
      if (row.registeredType === "document_proposal" && row.proposalState !== "pending") {
        obligation.blocked ??= {
          sourceRef,
          proposalId: row.documentProposalId,
          proposalState: row.proposalState ?? "unavailable",
        };
      }
    }
    obligations.set(row.documentId, obligation);
  }
  return { obligations: [...obligations.values()], frozenProposalIds };
}

/**
 * The refs a resubmission carries from the previous attempt: every obligated
 * document the request neither includes nor excludes. Refuses an exclusion that
 * names nothing carried or a document also included, and an uncovered document
 * whose proposal can no longer carry. Also returns the proposals the previous
 * attempt froze.
 */
async function resolveCarriedRefs(
  db: AppDb,
  input: {
    projectId: string;
    accountId: string;
    include: readonly string[];
    exclude: readonly string[];
    previousAttempt: PreviousResultAttempt | null;
  },
): Promise<{ carried: Map<string, number>; frozenProposalIds: ReadonlySet<string> }> {
  const carried = new Map<string, number>();
  const previous = input.previousAttempt;
  if (!previous) {
    const [first] = input.exclude;
    if (first !== undefined) {
      throw new McpToolError(formatResultExcludeError("first_attempt", first));
    }
    return { carried, frozenProposalIds: new Set() };
  }
  const { obligations, frozenProposalIds } = await loadDocumentObligations(db, previous.id);
  const obligated = new Set(obligations.map((obligation) => obligation.documentId));
  // An item whose source is deleted is named by a ref to the same frozen
  // document or by its own frozen ref.
  const deletedNamedBy = (ref: string) =>
    obligations.find(
      (obligation) =>
        obligation.documentId === null &&
        (obligation.documentRef === frozenDocumentRef(ref) || obligation.sourceRefs.includes(ref)),
    );
  const included = new Set<string>();
  // An include covers a deleted source; the explicit resolver refuses a ref that is gone.
  const includedDeleted = new Set<DocumentObligation>();
  for (const ref of input.include) {
    const documentId = await documentIdForRef(db, input, ref);
    if (documentId !== null) included.add(documentId);
    const deleted = deletedNamedBy(ref);
    if (deleted) includedDeleted.add(deleted);
  }
  const excluded = new Set<string>();
  const excludedDeleted = new Set<DocumentObligation>();
  for (const ref of input.exclude) {
    const deleted = deletedNamedBy(ref);
    if (deleted) {
      if (includedDeleted.has(deleted)) {
        throw new McpToolError(formatResultExcludeError("also_included", ref));
      }
      excludedDeleted.add(deleted);
    }
    const documentId = await documentIdForRef(db, input, ref);
    if (documentId !== null && obligated.has(documentId)) {
      if (included.has(documentId)) {
        throw new McpToolError(formatResultExcludeError("also_included", ref));
      }
      excluded.add(documentId);
    } else if (!deleted) {
      throw new McpToolError(formatResultExcludeError("nothing_to_exclude", ref));
    }
  }
  for (const obligation of obligations) {
    if (includedDeleted.has(obligation) || excludedDeleted.has(obligation)) continue;
    if (
      obligation.documentId !== null &&
      (included.has(obligation.documentId) || excluded.has(obligation.documentId))
    ) {
      continue;
    }
    if (obligation.blocked) {
      // A recorded document repair refuses an unreplaced proposal after collection.
      if (
        obligation.blocked.proposalId !== null &&
        previous.repairUnresolvedProposalIds.includes(obligation.blocked.proposalId)
      ) {
        continue;
      }
      throw new McpToolError(
        formatResultCarriedDocumentBlocked({
          documentRef: obligation.documentRef,
          sourceRef: obligation.blocked.sourceRef,
          proposalState: obligation.blocked.proposalState,
          attemptNumber: previous.attemptNumber,
        }),
      );
    }
    for (const ref of obligation.sourceRefs) carried.set(ref, previous.attemptNumber);
  }
  return { carried, frozenProposalIds };
}

async function discoverSupportingItems(
  db: AppDb,
  input: {
    projectId: string;
    projectSlug: string;
    taskId: string;
    attemptId: string;
    startPosition: number;
  },
): Promise<ResultItemInsert[]> {
  let position = input.startPosition;
  const items: ResultItemInsert[] = [];
  const [parent] = await db
    .select({ kind: tasks.kind })
    .from(tasks)
    .where(eq(tasks.id, input.taskId))
    .limit(1);
  const admissions =
    parent?.kind === "collab" ? await loadChildAdmissionsForParent(db, input.taskId) : [];
  const childPredicate =
    parent?.kind === "collab"
      ? eq(tasks.parentTaskId, input.taskId)
      : and(eq(tasks.projectId, input.projectId), eq(tasks.relatedTaskId, input.taskId));
  const directTasks = await db
    .select({
      id: tasks.id,
      projectId: tasks.projectId,
      number: tasks.number,
      title: tasks.title,
      projectSlug: projects.slug,
      outcome: taskStates.outcome,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(childPredicate)
    .orderBy(asc(tasks.number));
  for (const task of directTasks) {
    items.push({
      ...baseItem({
        projectId: input.projectId,
        attemptId: input.attemptId,
        position: position++,
        type: "task",
        role: "supporting",
        title: task.title,
        displayMetadata: {
          task: formatTaskRef(task.projectSlug, task.number),
          outcome: task.outcome,
          ...(task.projectId !== input.projectId
            ? {
                sourceKind: "linked_child",
                childTaskId: task.id,
                childProjectId: task.projectId,
                childProjectSlug: task.projectSlug,
              }
            : {}),
          ...(admissions.find((row) => row.childTaskIdentity === task.id)
            ? {
                childAdmissionId:
                  admissions.find((row) => row.childTaskIdentity === task.id)?.id ?? null,
              }
            : {}),
        },
      }),
      directTaskId: task.projectId === input.projectId ? task.id : input.taskId,
    });
  }

  const relatedResults = await db
    .select({
      childTaskId: tasks.id,
      childProjectId: tasks.projectId,
      resultNumber: taskResults.number,
      outcome: taskStates.outcome,
      projectSlug: projects.slug,
      resultId: taskResults.id,
      resultState: taskResults.state,
      number: tasks.number,
      title: tasks.title,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(
      taskResults,
      and(eq(taskResults.taskId, tasks.id), eq(taskResults.projectId, tasks.projectId)),
    )
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(childPredicate)
    .orderBy(asc(tasks.number), asc(taskResults.number))
    .for("share", { of: taskResults });
  for (const child of relatedResults) {
    if (child.resultState !== "accepted") continue;
    items.push({
      ...baseItem({
        projectId: input.projectId,
        attemptId: input.attemptId,
        position: position++,
        type: child.childProjectId === input.projectId ? "related_result" : "task",
        role: "supporting",
        title: child.title,
        displayMetadata: {
          task: formatTaskRef(child.projectSlug, child.number),
          outcome: child.outcome,
          ...(child.childProjectId !== input.projectId
            ? {
                sourceKind: "linked_child",
                childTaskId: child.childTaskId,
                childProjectId: child.childProjectId,
                childProjectSlug: child.projectSlug,
                acceptedResult: formatResultRef(child.projectSlug, child.resultNumber),
              }
            : {}),
          ...(admissions.find((row) => row.childTaskIdentity === child.childTaskId)
            ? {
                childAdmissionId:
                  admissions.find((row) => row.childTaskIdentity === child.childTaskId)?.id ?? null,
              }
            : {}),
        },
      }),
      ...(child.childProjectId === input.projectId
        ? { acceptedResultId: child.resultId, acceptedResultState: "accepted" as const }
        : { directTaskId: input.taskId }),
    });
  }

  const artifactRows = await db
    .select()
    .from(artifacts)
    .where(eq(artifacts.taskId, input.taskId))
    .orderBy(asc(artifacts.createdAt), asc(artifacts.id));
  for (const artifact of artifactRows) {
    if (
      NON_DELIVERABLE_ARTIFACT_TYPES.has(artifact.type) ||
      ["memory-created", "memory-updated", "memory-deleted"].includes(artifact.type)
    )
      continue;
    items.push({
      ...baseItem({
        projectId: input.projectId,
        attemptId: input.attemptId,
        position: position++,
        type: "artifact",
        role: "supporting",
        title: artifact.title || artifact.type,
        displayMetadata: {
          artifactSnapshot: {
            id: artifact.id,
            taskId: artifact.taskId,
            agentId: artifact.agentId,
            type: artifact.type,
            title: artifact.title,
            seq: artifact.seq,
            refData: lightArtifactRefData(artifact.refData),
            prNumber: artifact.prNumber,
            prUrl: artifact.prUrl,
            createdAt: artifact.createdAt.toISOString(),
          },
        },
      }),
      artifactTaskId: input.taskId,
      artifactId: artifact.id,
    });
  }

  const receipts = await db
    .select()
    .from(integrationActionReceipts)
    .where(
      and(
        eq(integrationActionReceipts.projectId, input.projectId),
        eq(integrationActionReceipts.actingTaskProjectId, input.projectId),
        eq(integrationActionReceipts.taskId, input.taskId),
        eq(integrationActionReceipts.state, "confirmed"),
        isNotNull(integrationActionReceipts.confirmedAt),
      ),
    )
    .orderBy(asc(integrationActionReceipts.createdAt), asc(integrationActionReceipts.id));
  for (const receipt of receipts) {
    items.push({
      ...baseItem({
        projectId: input.projectId,
        attemptId: input.attemptId,
        position: position++,
        type: "action_receipt",
        role: "receipt",
        title: receipt.providerOperation,
        displayMetadata: {
          target: receipt.target,
          providerIdentity: receipt.confirmedProviderIdentity,
          confirmedAt: receipt.confirmedAt?.toISOString() ?? null,
        },
      }),
      actionReceiptId: receipt.id,
    });
  }
  const projected = await projectLinkedChildResultItems(db, items);
  return items.filter((item, index) => {
    const id = resultItemChildAdmissionId(item);
    const visible = projected[index];
    return id === null || (visible !== undefined && resultItemChildAdmissionId(visible) === id);
  });
}

export async function collectResultItems(
  db: AppDb,
  input: {
    projectId: string;
    taskId: string;
    attemptId: string;
    policy: ResultPolicy;
    include: readonly string[];
    exclude: readonly string[];
    /** The attempt this submission replaces; its documents carry forward. */
    previousAttempt: PreviousResultAttempt | null;
    repository: RepositoryResultObservation | null;
    expectedCycle: number;
  },
): Promise<ResultItemInsert[]> {
  const [project] = await db
    .select({
      slug: projects.slug,
      accountId: projects.accountId,
      taskCycle: taskStates.cycle,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(and(eq(tasks.id, input.taskId), eq(projects.id, input.projectId)))
    .limit(1);
  if (!project) throw new McpToolError("Result project not found");
  if (project.taskCycle !== input.expectedCycle) {
    throw new McpToolError("task cycle changed during Result source resolution; retry");
  }
  const items: ResultItemInsert[] = [];
  if (input.repository) {
    const repository = input.repository;
    items.push({
      ...baseItem({
        projectId: input.projectId,
        attemptId: input.attemptId,
        position: 0,
        type: repository.kind,
        role: "primary",
        title: repository.branch,
        displayMetadata: {
          branch: repository.branch,
          headSha: repository.headSha,
          provider: repository.provider,
          prNumber: repository.prNumber,
          prUrl: repository.prUrl,
          runtimeStreamBarrier: repository.runtimeStreamBarrier ?? null,
        },
      }),
      snapshotSourceTaskId: input.taskId,
      snapshotBranch: repository.branch,
      snapshotHeadSha: repository.headSha,
      snapshotProvider: repository.provider,
      snapshotPrNumber: repository.prNumber,
      snapshotPrUrl: repository.prUrl,
      snapshotMergeCommitSha: repository.mergeCommitSha,
      snapshotProviderReceipt: repository.providerReceipt,
    });
  }
  const { carried, frozenProposalIds: previousAttemptProposalIds } = await resolveCarriedRefs(db, {
    projectId: input.projectId,
    accountId: project.accountId,
    include: input.include,
    exclude: input.exclude,
    previousAttempt: input.previousAttempt,
  });
  const explicit = await resolveExplicitItems(db, {
    projectId: input.projectId,
    taskId: input.taskId,
    attemptId: input.attemptId,
    refs: [...input.include, ...carried.keys()],
    startPosition: items.length,
    projectSlug: project.slug,
    accountId: project.accountId,
    expectedCycle: input.expectedCycle,
    carried,
    previousAttemptProposalIds,
  });
  items.push(...explicit);
  items.push(
    ...(await discoverSupportingItems(db, {
      projectId: input.projectId,
      projectSlug: project.slug,
      taskId: input.taskId,
      attemptId: input.attemptId,
      startPosition: items.length,
    })),
  );
  const hasPrimary = items.some((item) => item.role === "primary");
  if (input.policy.conversation && !hasPrimary) {
    throw new McpToolError(
      "conversational tasks use post_to_channel for replies; submit_result needs a primary item: attach the document or Slack observation that carries the output",
    );
  }
  if (!hasPrimary && items.length > 0 && input.policy.primaryKind !== "itemless") {
    throw new McpToolError("a nonempty Result cannot contain only supporting items");
  }
  if (!hasPrimary && input.policy.primaryKind !== "itemless") {
    throw new McpToolError("Result primary evidence is missing");
  }
  return items;
}

export async function assertAttemptOwnsRepositoryHead(
  db: AppDb | Tx,
  attemptId: string,
  headSha: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: resultAttempts.id })
    .from(resultAttempts)
    .innerJoin(resultItems, eq(resultItems.attemptId, resultAttempts.id))
    .where(
      and(
        eq(resultAttempts.id, attemptId),
        eq(resultItems.snapshotHeadSha, headSha),
        eq(resultItems.registeredType, "repository_snapshot"),
        eq(resultItems.role, "primary"),
      ),
    )
    .limit(1);
  return row !== undefined;
}
