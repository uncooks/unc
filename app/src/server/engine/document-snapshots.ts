import { bestEffortInSavepoint } from "@/server/db/best-effort-savepoint";
import { hasManagerAuthority } from "@/lib/manager-authority";
import { goalPrivateDocumentProposalsSql } from "@/server/db/goal-document-provenance";
import { resolveEffectiveDocumentAttachment } from "@/server/engine/document-effective-attachments";
import {
  lockDocumentGoalContext,
  revalidateDocumentGoalContext,
  resolveDocumentGoalContext,
} from "@/server/engine/goal-document-staging";
import { and, eq } from "drizzle-orm";
import {
  formatDocumentProposalRef,
  formatDocumentRef,
  formatDocumentRevisionRef,
  formatTaskRef,
  type DocumentTaskRefSource,
} from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  documentBindings,
  documentProposals,
  goalDocumentHeads,
  documentRevisions,
  documents,
  projects,
  members,
  tasks,
  type DocumentPlacement,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import type { ResolvedMcpSession } from "@/server/mcp/session";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

export interface ExactDocumentSnapshot {
  sourceKind: "document_revision" | "document_proposal";
  sourceId: string;
  ref: string;
  documentRef: string;
  documentId: string;
  documentProjectId: string;
  documentAccountId: string;
  projectSlug: string;
  sequence: number;
  title: string;
  kind: string | null;
  body: string;
  placement: DocumentPlacement;
  sourceTaskRef: string | null;
  backing: "native" | "provider";
  baseRevisionId: string | null;
  baseRevisionVersion: number | null;
}

export interface RuntimeDocumentSourceOwner {
  taskId: string;
  agentId: number;
  runtimeId: string;
  executionGeneration: number;
  spawnIncarnationId: string;
  requiredAttachmentId?: string;
}

interface DocumentAuthorityOwner {
  userId?: string;
  taskId: string;
  taskProjectId: string;
  accountId: string;
  requiredAttachmentId?: string;
  requireAttachment?: boolean;
}

async function loadBacking(db: AppDb | Tx, documentId: string): Promise<"native" | "provider"> {
  const [binding] = await db
    .select({ id: documentBindings.id })
    .from(documentBindings)
    .where(and(eq(documentBindings.documentId, documentId), eq(documentBindings.state, "live")))
    .limit(1);
  return binding ? "provider" : "native";
}

/** Identify and fence the document without reading any exact-source content.
 * Callers hold their own task fence before acquiring this lock. A separate
 * statement must load the bytes after a retention writer releases the fence.
 */
async function lockExactDocumentSource(
  db: AppDb | Tx,
  source:
    | { kind: "document_revision" | "document_proposal"; id: string }
    | { projectSlug: string; sequence: number; accountId?: string },
): Promise<void> {
  const sourceTable =
    "id" in source && source.kind === "document_proposal" ? documentProposals : documentRevisions;
  await db
    .select({ id: documents.id })
    .from(documents)
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .where(
      "id" in source
        ? eq(
            documents.id,
            db
              .select({ documentId: sourceTable.documentId })
              .from(sourceTable)
              .where(eq(sourceTable.id, source.id)),
          )
        : and(
            eq(projects.slug, source.projectSlug),
            eq(documents.seq, source.sequence),
            source.accountId === undefined ? undefined : eq(projects.accountId, source.accountId),
          ),
    )
    .for("share", { of: documents });
}

export async function assertDocumentAuthority(
  db: AppDb | Tx,
  owner: DocumentAuthorityOwner,
  snapshot: ExactDocumentSnapshot,
): Promise<void> {
  if (snapshot.documentAccountId !== owner.accountId) {
    throw new McpToolError("document source is unavailable");
  }
  const observedGoal = await resolveDocumentGoalContext(db, owner.taskId);
  // Authority must never bless a snapshot captured before retention acquired
  // the document fence, even when the private provenance has been removed.
  const current = await loadExactDocumentSnapshotById(db, {
    kind: snapshot.sourceKind,
    id: snapshot.sourceId,
  });
  if (
    !current ||
    current.body !== snapshot.body ||
    current.title !== snapshot.title ||
    current.kind !== snapshot.kind
  ) {
    throw new McpToolError("document source is unavailable");
  }
  const effective = await resolveEffectiveDocumentAttachment(db, {
    taskId: owner.taskId,
    documentId: snapshot.documentId,
    lock: true,
  });
  await db
    .select({ id: goalDocumentHeads.id })
    .from(goalDocumentHeads)
    .where(
      and(
        eq(goalDocumentHeads.documentId, snapshot.documentId),
        eq(goalDocumentHeads.state, "pending"),
      ),
    )
    .for("share");
  await revalidateDocumentGoalContext(db, owner.taskId, observedGoal);
  if (snapshot.sourceKind === "document_proposal") {
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Shared provenance SQL is a read-only recursive SELECT.
    const privateHeads = await db.execute(
      goalPrivateDocumentProposalsSql({
        documentId: snapshot.documentId,
        proposalId: snapshot.sourceId,
      }),
    );
    if (privateHeads.rows.length > 0) {
      const goal = await resolveDocumentGoalContext(db, owner.taskId);
      const allowedGoal =
        goal && privateHeads.rows.some((row) => row.goal_task_id === goal.goalTaskId);
      const [human] =
        owner.userId === undefined
          ? []
          : await db
              .select({ id: members.id })
              .from(members)
              .where(
                and(eq(members.userId, owner.userId), eq(members.organizationId, owner.accountId)),
              )
              .limit(1);
      if (!allowedGoal && !human) throw new McpToolError("document source is unavailable");
    }
  }
  if (
    snapshot.documentProjectId === owner.taskProjectId &&
    owner.requiredAttachmentId === undefined &&
    !owner.requireAttachment
  )
    return;
  if (
    !effective ||
    (owner.requiredAttachmentId !== undefined &&
      !effective.grants.some((grant) => grant.id === owner.requiredAttachmentId))
  )
    throw new McpToolError("document source is unavailable");
}

async function loadRevisionSnapshot(
  db: AppDb | Tx,
  input: {
    id?: string;
    accountId?: string;
    projectSlug?: string;
    sequence?: number;
    revision?: number;
  },
): Promise<ExactDocumentSnapshot | null> {
  const [row] = await db
    .select({ revision: documentRevisions, document: documents, project: projects })
    .from(documentRevisions)
    .innerJoin(
      documents,
      and(
        eq(documents.id, documentRevisions.documentId),
        eq(documents.projectId, documentRevisions.projectId),
        eq(documents.state, "live"),
      ),
    )
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .where(
      and(
        input.id === undefined ? undefined : eq(documentRevisions.id, input.id),
        input.accountId === undefined ? undefined : eq(projects.accountId, input.accountId),
        input.projectSlug === undefined ? undefined : eq(projects.slug, input.projectSlug),
        input.sequence === undefined ? undefined : eq(documents.seq, input.sequence),
        input.revision === undefined ? undefined : eq(documentRevisions.version, input.revision),
      ),
    )
    .limit(1);
  if (!row) return null;
  const backing = await loadBacking(db, row.document.id);
  return {
    sourceKind: "document_revision",
    sourceId: row.revision.id,
    ref: formatDocumentRevisionRef(row.project.slug, row.document.seq, row.revision.version),
    documentRef: formatDocumentRef(row.project.slug, row.document.seq),
    documentId: row.document.id,
    documentProjectId: row.document.projectId,
    documentAccountId: row.project.accountId,
    projectSlug: row.project.slug,
    sequence: row.document.seq,
    title: row.revision.title,
    kind: row.revision.kind,
    body: row.revision.canonicalMarkdown,
    placement: row.document.placement,
    sourceTaskRef:
      row.document.sourceTaskNumber === null
        ? null
        : formatTaskRef(row.project.slug, row.document.sourceTaskNumber),
    backing,
    baseRevisionId: row.revision.id,
    baseRevisionVersion: row.revision.version,
  };
}

async function loadProposalSnapshot(
  db: AppDb | Tx,
  input: {
    id?: string;
    accountId?: string;
    projectSlug?: string;
    sequence?: number;
    proposal?: number;
  },
): Promise<ExactDocumentSnapshot | null> {
  const [row] = await db
    .select({ proposal: documentProposals, document: documents, project: projects })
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
        input.id === undefined ? undefined : eq(documentProposals.id, input.id),
        input.accountId === undefined ? undefined : eq(projects.accountId, input.accountId),
        input.projectSlug === undefined ? undefined : eq(projects.slug, input.projectSlug),
        input.sequence === undefined ? undefined : eq(documents.seq, input.sequence),
        input.proposal === undefined ? undefined : eq(documentProposals.number, input.proposal),
      ),
    )
    .limit(1);
  if (
    !row ||
    (row.proposal.createdByAgentWireName === "retention" &&
      row.proposal.title === "[retained document proposal removed]")
  )
    return null;
  let baseRevision: number | null = null;
  if (row.proposal.baseRevisionId !== null) {
    const [base] = await db
      .select({ version: documentRevisions.version })
      .from(documentRevisions)
      .where(
        and(
          eq(documentRevisions.documentId, row.document.id),
          eq(documentRevisions.id, row.proposal.baseRevisionId),
        ),
      )
      .limit(1);
    if (!base) return null;
    baseRevision = base.version;
  }
  const backing =
    row.document.state === "reserved" ? "native" : await loadBacking(db, row.document.id);
  return {
    sourceKind: "document_proposal",
    sourceId: row.proposal.id,
    ref: formatDocumentProposalRef(
      row.project.slug,
      row.document.seq,
      row.proposal.number,
      baseRevision,
    ),
    documentRef: formatDocumentRef(row.project.slug, row.document.seq),
    documentId: row.document.id,
    documentProjectId: row.document.projectId,
    documentAccountId: row.project.accountId,
    projectSlug: row.project.slug,
    sequence: row.document.seq,
    title: row.proposal.title,
    kind: row.proposal.kind,
    body: row.proposal.canonicalMarkdown,
    placement: row.document.placement,
    sourceTaskRef:
      row.document.sourceTaskNumber === null
        ? null
        : formatTaskRef(row.project.slug, row.document.sourceTaskNumber),
    backing,
    baseRevisionId: row.proposal.baseRevisionId,
    baseRevisionVersion: baseRevision,
  };
}

export async function loadExactDocumentSnapshotByRef(
  db: AppDb | Tx,
  ref: DocumentTaskRefSource,
  options: { accountId?: string } = {},
): Promise<ExactDocumentSnapshot | null> {
  await lockExactDocumentSource(db, {
    projectSlug: ref.projectSlug,
    sequence: ref.documentSequence,
    ...options,
  });
  if (ref.kind === "documentRevision") {
    return loadRevisionSnapshot(db, {
      projectSlug: ref.projectSlug,
      accountId: options.accountId,
      sequence: ref.documentSequence,
      revision: ref.revision,
    });
  }
  const snapshot = await loadProposalSnapshot(db, {
    projectSlug: ref.projectSlug,
    accountId: options.accountId,
    sequence: ref.documentSequence,
    proposal: ref.proposal,
  });
  if (!snapshot) return null;
  return snapshot.baseRevisionVersion === ref.baseRevision ? snapshot : null;
}

export async function loadExactDocumentSnapshotById(
  db: AppDb | Tx,
  source: { kind: "document_revision" | "document_proposal"; id: string },
): Promise<ExactDocumentSnapshot | null> {
  await lockExactDocumentSource(db, source);
  return source.kind === "document_revision"
    ? loadRevisionSnapshot(db, { id: source.id })
    : loadProposalSnapshot(db, { id: source.id });
}

export async function resolveAuthorizedExactDocumentSnapshot(
  db: AppDb,
  session: ResolvedMcpSession,
  ref: DocumentTaskRefSource,
): Promise<ExactDocumentSnapshot> {
  return db.transaction(async (tx) => {
    const observedGoal = await lockDocumentGoalContext(tx, session.taskId);
    const [host] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(
        and(
          eq(tasks.id, session.taskId),
          eq(tasks.projectId, session.projectId),
          eq(projects.accountId, session.accountId),
        ),
      )
      .limit(1)
      .for("share", { of: tasks });
    if (!host) throw new McpToolError("document source is unavailable");
    const snapshot = await loadExactDocumentSnapshotByRef(tx, ref, {
      accountId: session.accountId,
    });
    if (!snapshot) throw new McpToolError("document source is unavailable");
    await assertDocumentAuthority(
      tx,
      {
        taskId: session.taskId,
        taskProjectId: session.projectId,
        accountId: session.accountId,
        ...(hasManagerAuthority(session) && session.userId !== undefined
          ? { userId: session.userId }
          : {}),
      },
      snapshot,
    );
    await revalidateDocumentGoalContext(tx, session.taskId, observedGoal);
    return snapshot;
  });
}

export async function authorizeRuntimeExactDocumentSource(
  db: AppDb,
  input: RuntimeDocumentSourceOwner & {
    source: { kind: "document_revision" | "document_proposal"; id: string };
  },
): Promise<ExactDocumentSnapshot | null> {
  return db.transaction(async (tx) => {
    const observedGoal = await lockDocumentGoalContext(tx, input.taskId);
    const [caller] = await tx
      .select({ taskProjectId: tasks.projectId, accountId: projects.accountId })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .innerJoin(
        agents,
        and(
          eq(agents.taskId, tasks.id),
          eq(agents.id, input.agentId),
          eq(agents.runtimeId, input.runtimeId),
          eq(agents.executionGeneration, input.executionGeneration),
          eq(agents.turnIncarnationId, input.spawnIncarnationId),
        ),
      )
      .where(eq(tasks.id, input.taskId))
      .limit(1)
      .for("share", { of: tasks });
    if (!caller) return null;
    const snapshot = await loadExactDocumentSnapshotById(tx, input.source);
    if (!snapshot) return null;
    const authority = await bestEffortInSavepoint(
      tx,
      "runtime document source authority",
      (sp) =>
        assertDocumentAuthority(
          sp,
          {
            taskId: input.taskId,
            taskProjectId: caller.taskProjectId,
            accountId: caller.accountId,
            ...(input.requiredAttachmentId === undefined
              ? {}
              : { requiredAttachmentId: input.requiredAttachmentId }),
          },
          snapshot,
        ),
      {
        // Missing or changed document/goal authority returns no document content.
        isExpected: (error) =>
          error instanceof McpToolError && !error.failure && error.cause === undefined,
      },
    );
    if (!authority.ok) return null;
    await revalidateDocumentGoalContext(tx, input.taskId, observedGoal);
    return snapshot;
  });
}
