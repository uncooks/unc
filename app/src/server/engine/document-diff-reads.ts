import {
  loadGoalDocumentTip,
  resolveDocumentGoalContext,
} from "@/server/engine/goal-document-staging";
import { resolveEffectiveDocumentAttachment } from "@/server/engine/document-effective-attachments";
import { taskRevisionWriteRefusal } from "@/server/engine/document-diff-task-writes";
import { and, eq } from "drizzle-orm";
import { parseDocumentTaskRefSource, parseUncRef } from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import {
  documentProposals,
  documentRevisions,
  documents,
  members,
  projects,
  resultAttempts,
  resultItems,
  taskResults,
  tasks,
} from "@/server/db/schema";
import { changedDocumentFields, type ChangedDocumentField } from "@/server/engine/document-diffs";
import {
  loadExactDocumentSnapshotById,
  loadExactDocumentSnapshotByRef,
  type ExactDocumentSnapshot,
} from "@/server/engine/document-snapshots";
import type { DocumentDiffCommentsTarget } from "@/server/engine/document-diff-comments";
import {
  resultRevisionItemMatch,
  type ResultRevisionItemPair,
} from "@/server/engine/results/revision-item-diff";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

export interface BrowserDocumentDiffReadInput {
  projectId: string;
  taskId: string;
  userId: string;
  target: DocumentDiffCommentsTarget;
  resultAttemptRef?: string;
}

export interface BrowserExactDocumentSnapshot {
  ref: string;
  sourceKind: "document_revision" | "document_proposal";
  title: string;
  kind: string | null;
  body: string;
}

export interface BrowserDocumentDiffRead {
  target: DocumentDiffCommentsTarget;
  resultAttemptRef?: string;
  documentRef: string;
  fromRef: string | null;
  toRef: string;
  document: {
    projectSlug: string;
    sequence: number;
    placement: ExactDocumentSnapshot["placement"];
    sourceTaskRef: string | null;
    backing: ExactDocumentSnapshot["backing"];
  };
  from: BrowserExactDocumentSnapshot | null;
  to: BrowserExactDocumentSnapshot;
  fields: ChangedDocumentField[];
}

interface ReadOwner {
  taskId: string;
  projectId: string;
  accountId: string;
  projectSlug: string;
}

export class DocumentDiffReadUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DocumentDiffReadUnavailableError";
  }
}

export interface BrowserDocumentProposalContext {
  projectId: string;
  taskId: string;
}

/** Resolve the proposal's own frozen task relation for a canonical link.
 * The diff read still performs document and attachment authorization. */
export async function resolveBrowserDocumentProposalContext(
  db: AppDb,
  input: { userId: string; proposalRef: string; contextProjectId?: string },
): Promise<BrowserDocumentProposalContext> {
  const parsed = parseDocumentTaskRefSource(input.proposalRef);
  if (parsed?.kind !== "documentProposal")
    unavailable(`${input.proposalRef} is not a document proposal reference`);
  const [contextProject] = input.contextProjectId
    ? await db
        .select({ accountId: projects.accountId })
        .from(projects)
        .innerJoin(
          members,
          and(eq(members.organizationId, projects.accountId), eq(members.userId, input.userId)),
        )
        .where(eq(projects.id, input.contextProjectId))
        .limit(1)
    : [];
  if (input.contextProjectId && !contextProject)
    unavailable(`Project ${input.contextProjectId} not found`);
  const rows = await db
    .select({
      projectId: documentProposals.taskProjectId,
      taskId: tasks.id,
      baseRevisionId: documentProposals.baseRevisionId,
      baseVersion: documentRevisions.version,
    })
    .from(documentProposals)
    .innerJoin(
      documents,
      and(
        eq(documents.id, documentProposals.documentId),
        eq(documents.projectId, documentProposals.documentProjectId),
        eq(documents.seq, parsed.documentSequence),
      ),
    )
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, input.userId)),
    )
    .innerJoin(
      tasks,
      and(
        eq(tasks.id, documentProposals.taskId),
        eq(tasks.projectId, documentProposals.taskProjectId),
      ),
    )
    .leftJoin(
      documentRevisions,
      and(
        eq(documentRevisions.id, documentProposals.baseRevisionId),
        eq(documentRevisions.documentId, documentProposals.documentId),
      ),
    )
    .where(
      and(
        eq(projects.slug, parsed.projectSlug),
        eq(documentProposals.number, parsed.proposal),
        contextProject ? eq(projects.accountId, contextProject.accountId) : undefined,
      ),
    )
    .limit(2);
  const row = rows.length === 1 ? rows[0] : undefined;
  if (!row) unavailable(`Document proposal ${input.proposalRef} not found`);
  if (
    row.baseRevisionId === null
      ? parsed.baseRevision !== null
      : row.baseVersion !== parsed.baseRevision
  ) {
    unavailable(
      `Base revision ${parsed.baseRevision === null ? "none" : String(parsed.baseRevision)} is no longer the diff base of ${input.proposalRef} (now ${row.baseVersion === null ? "none" : String(row.baseVersion)})`,
    );
  }
  return { projectId: row.projectId, taskId: row.taskId };
}

function unavailable(message: string): never {
  throw new DocumentDiffReadUnavailableError(message);
}

function describeSource(ref: NonNullable<ReturnType<typeof parseDocumentTaskRefSource>>): string {
  const document = `${ref.projectSlug} document ${String(ref.documentSequence)}`;
  return ref.kind === "documentRevision"
    ? `${document} revision ${String(ref.revision)}`
    : `${document} proposal ${String(ref.proposal)}`;
}

async function loadOwner(tx: Tx, input: BrowserDocumentDiffReadInput): Promise<ReadOwner> {
  const [owner] = await tx
    .select({
      taskId: tasks.id,
      projectId: tasks.projectId,
      accountId: projects.accountId,
      projectSlug: projects.slug,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, input.userId)),
    )
    .where(
      and(
        eq(tasks.id, input.taskId),
        eq(tasks.projectId, input.projectId),
        taskVisibleToUserSql(input.userId),
        projectAccessSql(projects.id),
      ),
    )
    .limit(1);
  if (!owner) unavailable(`Task ${input.taskId} not found in project ${input.projectId}`);
  return owner;
}

async function authorizeSnapshot(
  tx: Tx,
  owner: ReadOwner,
  ref: NonNullable<ReturnType<typeof parseDocumentTaskRefSource>>,
): Promise<ExactDocumentSnapshot> {
  const snapshot = await loadExactDocumentSnapshotByRef(tx, ref, { accountId: owner.accountId });
  if (!snapshot) unavailable(`${describeSource(ref)} not found`);
  if (snapshot.documentProjectId === owner.projectId) return snapshot;
  const attachment = await resolveEffectiveDocumentAttachment(tx, {
    taskId: owner.taskId,
    documentId: snapshot.documentId,
  });
  if (!attachment) unavailable(`${describeSource(ref)} is not attached to task ${owner.taskId}`);
  return snapshot;
}

async function resolveProposalTarget(
  tx: Tx,
  owner: ReadOwner,
  target: Extract<DocumentDiffCommentsTarget, { kind: "proposal_diff" }>,
) {
  const parsed = parseDocumentTaskRefSource(target.proposalRef);
  if (parsed?.kind !== "documentProposal")
    unavailable(`${target.proposalRef} is not a document proposal reference`);
  const to = await authorizeSnapshot(tx, owner, parsed);
  const [proposal] = await tx
    .select()
    .from(documentProposals)
    .where(eq(documentProposals.id, to.sourceId))
    .limit(1);
  if (!proposal) unavailable(`Document proposal ${target.proposalRef} not found`);
  if (proposal.taskProjectId !== owner.projectId || proposal.taskId !== owner.taskId) {
    const goal = await resolveDocumentGoalContext(tx, owner.taskId);
    const tip = goal ? await loadGoalDocumentTip(tx, goal, to.documentId) : null;
    if (tip?.proposal.id !== proposal.id)
      unavailable(
        `Document proposal ${target.proposalRef} belongs to another task and is not its goal's current proposal`,
      );
  }
  const from =
    to.baseRevisionId === null
      ? null
      : await loadExactDocumentSnapshotById(tx, {
          kind: "document_revision",
          id: to.baseRevisionId,
        });
  if (to.baseRevisionId !== null && (!from || from.documentId !== to.documentId))
    unavailable(`Base revision of ${target.proposalRef} not found`);
  return {
    target: { kind: "proposal_diff" as const, proposalRef: to.ref },
    proposalId: proposal.id,
    revisionPair: null,
    from,
    to,
  };
}

async function resolveRevisionTarget(
  tx: Tx,
  owner: ReadOwner,
  target: Extract<DocumentDiffCommentsTarget, { kind: "revision_diff" }>,
  resultContext: boolean,
) {
  const documentRef = parseUncRef(target.documentRef);
  const toParsed = parseDocumentTaskRefSource(target.toRef);
  const fromParsed = target.fromRef === null ? null : parseDocumentTaskRefSource(target.fromRef);
  if (documentRef?.kind !== "document")
    unavailable(`${target.documentRef} is not a document reference`);
  if (toParsed?.kind !== "documentRevision")
    unavailable(`${target.toRef} is not a document revision reference`);
  if (target.fromRef !== null && fromParsed?.kind !== "documentRevision")
    unavailable(`${target.fromRef} is not a document revision reference`);
  if (
    documentRef.projectSlug !== toParsed.projectSlug ||
    documentRef.documentSequence !== toParsed.documentSequence
  )
    unavailable(`${target.toRef} is not a revision of ${target.documentRef}`);
  if (
    fromParsed !== null &&
    (fromParsed.projectSlug !== toParsed.projectSlug ||
      fromParsed.documentSequence !== toParsed.documentSequence)
  )
    unavailable(`${target.fromRef ?? ""} is not a revision of ${target.documentRef}`);
  const to = await authorizeSnapshot(tx, owner, toParsed);
  const from =
    fromParsed?.kind === "documentRevision" ? await authorizeSnapshot(tx, owner, fromParsed) : null;
  if (from !== null && from.documentId !== to.documentId)
    unavailable(`${target.fromRef ?? ""} and ${target.toRef} are revisions of different documents`);
  const revisionPair = { toRevisionId: to.sourceId, fromRevisionId: from?.sourceId ?? null };
  // A Result revision item's pair is checked against its frozen base instead.
  if (resultContext) {
    return {
      target: {
        kind: "revision_diff" as const,
        documentRef: to.documentRef,
        fromRef: from?.ref ?? null,
        toRef: to.ref,
      },
      proposalId: null,
      revisionPair,
      from,
      to,
    };
  }
  const refusal = await taskRevisionWriteRefusal(tx, {
    taskId: owner.taskId,
    documentProjectId: to.documentProjectId,
    documentId: to.documentId,
    toRevision: toParsed.revision,
    fromRevision: fromParsed?.kind === "documentRevision" ? fromParsed.revision : null,
    toRef: target.toRef,
  });
  if (refusal !== null) unavailable(refusal);
  return {
    target: {
      kind: "revision_diff" as const,
      documentRef: to.documentRef,
      fromRef: from?.ref ?? null,
      toRef: to.ref,
    },
    proposalId: null,
    revisionPair: null,
    from,
    to,
  };
}

async function validateResultReadContext(
  tx: Tx,
  owner: ReadOwner,
  resultAttemptRef: string | undefined,
  source: { proposalId: string | null; revisionPair: ResultRevisionItemPair | null },
): Promise<string | undefined> {
  if (resultAttemptRef === undefined) return undefined;
  const itemMatch =
    source.proposalId !== null
      ? and(
          eq(resultItems.registeredType, "document_proposal"),
          eq(resultItems.documentProposalId, source.proposalId),
        )
      : source.revisionPair !== null
        ? resultRevisionItemMatch(source.revisionPair)
        : unavailable(`${resultAttemptRef} has no document item for this diff`);
  const parsed = parseUncRef(resultAttemptRef);
  if (parsed?.kind !== "resultAttempt")
    unavailable(`${resultAttemptRef} is not a result attempt reference`);
  if (parsed.projectSlug !== owner.projectSlug)
    unavailable(`${resultAttemptRef} is not in project ${owner.projectSlug}`);
  const [context] = await tx
    .select({ attemptId: resultAttempts.id })
    .from(taskResults)
    .innerJoin(resultAttempts, eq(resultAttempts.resultId, taskResults.id))
    .innerJoin(resultItems, and(eq(resultItems.attemptId, resultAttempts.id), itemMatch))
    .where(
      and(
        eq(taskResults.projectId, owner.projectId),
        eq(taskResults.taskId, owner.taskId),
        eq(taskResults.number, parsed.resultSequence),
        eq(resultAttempts.projectId, owner.projectId),
        eq(resultAttempts.taskId, owner.taskId),
        eq(resultAttempts.attemptNumber, parsed.attempt),
      ),
    )
    .limit(1);
  if (!context) unavailable(`${resultAttemptRef} does not contain this document change`);
  return resultAttemptRef;
}

function publicSnapshot(snapshot: ExactDocumentSnapshot): BrowserExactDocumentSnapshot {
  return {
    ref: snapshot.ref,
    sourceKind: snapshot.sourceKind,
    title: snapshot.title,
    kind: snapshot.kind,
    body: snapshot.body,
  };
}

export async function readBrowserDocumentDiff(
  db: AppDb,
  input: BrowserDocumentDiffReadInput,
): Promise<BrowserDocumentDiffRead> {
  return db.transaction(async (tx) => {
    const owner = await loadOwner(tx, input);
    const resolved =
      input.target.kind === "proposal_diff"
        ? await resolveProposalTarget(tx, owner, input.target)
        : await resolveRevisionTarget(
            tx,
            owner,
            input.target,
            input.resultAttemptRef !== undefined,
          );
    const resultAttemptRef = await validateResultReadContext(
      tx,
      owner,
      input.resultAttemptRef,
      resolved,
    );
    return {
      target: resolved.target,
      ...(resultAttemptRef === undefined ? {} : { resultAttemptRef }),
      documentRef: resolved.to.documentRef,
      fromRef: resolved.from?.ref ?? null,
      toRef: resolved.to.ref,
      document: {
        projectSlug: resolved.to.projectSlug,
        sequence: resolved.to.sequence,
        placement: resolved.to.placement,
        sourceTaskRef: resolved.to.sourceTaskRef,
        backing: resolved.to.backing,
      },
      from: resolved.from === null ? null : publicSnapshot(resolved.from),
      to: publicSnapshot(resolved.to),
      fields: changedDocumentFields(resolved.from, resolved.to),
    };
  });
}
