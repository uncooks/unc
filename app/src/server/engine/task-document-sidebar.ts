import { activeDocumentTaskAttachmentSql } from "@/server/db/task-attachment-rows";
import { resolveDocumentGoalContext } from "@/server/engine/goal-document-staging";
import { resolveEffectiveDocumentAttachments } from "@/server/engine/document-effective-attachments";
import { aliasedTable, and, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import {
  formatDocumentProposalRef,
  formatDocumentRef,
  formatDocumentRevisionRef,
} from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import {
  documentChangelog,
  goalDocumentHeads,
  documentProposals,
  documentRevisions,
  documents,
  members,
  projects,
  taskAttachments,
  taskStates,
  tasks,
} from "@/server/db/schema";

export const TASK_DOCUMENT_SIDEBAR_LIMIT = 100;

export interface TaskDocumentSidebarItem {
  documentRef: string;
  projectId: string;
  title: string;
  kind: string | null;
  status: "attached" | "created" | "updated";
  target:
    | { kind: "revision"; documentId: string; revisionId: string; ref: string }
    | { kind: "proposal_diff"; proposalRef: string }
    | { kind: "revision_diff"; documentRef: string; fromRef: string | null; toRef: string };
  activityAt: Date;
}

interface RankedSidebarItem {
  group: 0 | 1 | 2;
  documentId: string;
  item: TaskDocumentSidebarItem;
}

interface ProposalCandidateRow {
  documentId: string;
  projectId: string;
  projectSlug: string;
  documentSeq: number;
  proposalId: string;
  proposalNumber: number;
  proposalState: "pending" | "staged" | "applied";
  title: string;
  kind: string | null;
  baseRevisionId: string | null;
  baseVersion: number | null;
  appliedRevisionId: string | null;
  appliedVersion: number | null;
  activityAt: Date;
  groupRank: number;
  sourceRank: number;
}

interface DirectCandidateRow {
  documentId: string;
  projectId: string;
  projectSlug: string;
  documentSeq: number;
  action: "create" | "update" | "patch";
  title: string;
  kind: string | null;
  revisionId: string;
  revisionVersion: number;
  previousVersion: number | null;
  activityAt: Date;
  sourceRank: number;
}

/**
 * Read the task sidebar's document projection. Candidate result queries are
 * bounded, and inherited authority is resolved once for the task. Cross-project
 * history requires an effective own or inherited grant.
 * Staged contributions retain their task ownership and never become applied rows.
 */
export async function loadTaskDocumentSidebarItems(
  db: AppDb,
  input: { userId: string; projectId: string; taskId: string; limit?: number },
): Promise<TaskDocumentSidebarItem[] | null> {
  const limit = Math.max(
    1,
    Math.min(input.limit ?? TASK_DOCUMENT_SIDEBAR_LIMIT, TASK_DOCUMENT_SIDEBAR_LIMIT),
  );
  const [host] = await db
    .select({
      projectId: tasks.projectId,
      accountId: projects.accountId,
      cycle: taskStates.cycle,
      kind: tasks.kind,
      relatedTaskId: tasks.relatedTaskId,
      goalTaskId: tasks.goalTaskId,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, input.userId)),
    )
    .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
    .limit(1);
  if (!host) return null;

  const goal =
    host.kind === "goal" || host.relatedTaskId !== null || host.goalTaskId !== null
      ? await resolveDocumentGoalContext(db, input.taskId)
      : null;
  const effective = goal
    ? await resolveEffectiveDocumentAttachments(db, { taskId: input.taskId })
    : [];
  const effectiveDocumentIds = effective.map((entry) => entry.documentId);
  const effectiveGrantIds = effective.flatMap((entry) => {
    const grant = entry.own ?? entry.goal;
    return grant ? [grant.id] : [];
  });
  const effectiveAuthority =
    effectiveDocumentIds.length > 0 ? inArray(documents.id, effectiveDocumentIds) : sql`false`;
  const ownStaged =
    goal && host.kind !== "goal"
      ? sql`
    EXISTS (
      WITH RECURSIVE visible_staged AS (
        SELECT p.id, p.base_proposal_id FROM goal_document_heads h
        JOIN document_proposals p ON p.id = h.proposal_id AND p.document_id = h.document_id
        WHERE h.goal_task_id = ${goal.goalTaskId} AND h.state = 'pending'
          AND h.document_id = document_proposals.document_id
        UNION
        SELECT p.id, p.base_proposal_id FROM document_proposals p
        JOIN visible_staged v ON p.id = v.base_proposal_id
      )
      SELECT 1 FROM visible_staged WHERE visible_staged.id = document_proposals.id
    )
  `
      : sql`false`;

  const proposalBase = aliasedTable(documentRevisions, "sidebar_proposal_base");
  const proposalApplied = aliasedTable(documentRevisions, "sidebar_proposal_applied");
  const proposalAttachment = aliasedTable(taskAttachments, "sidebar_proposal_attachment");
  const proposalCandidates = db
    .select({
      documentId: sql<string>`${documents.id}`.as("document_id"),
      projectId: documents.projectId,
      projectSlug: projects.slug,
      documentSeq: documents.seq,
      proposalId: sql<string>`${documentProposals.id}`.as("proposal_id"),
      proposalNumber: documentProposals.number,
      proposalState: documentProposals.state,
      title: documentProposals.title,
      kind: documentProposals.kind,
      baseRevisionId: documentProposals.baseRevisionId,
      baseVersion: sql<number | null>`${proposalBase.version}`.as("base_version"),
      appliedRevisionId: documentProposals.appliedRevisionId,
      appliedVersion: sql<number | null>`${proposalApplied.version}`.as("applied_version"),
      activityAt:
        sql<Date>`coalesce(${documentProposals.decidedAt}, ${documentProposals.createdAt})`
          .mapWith(documentProposals.createdAt)
          .as("activity_at"),
      groupRank:
        sql<number>`case when ${documentProposals.state} = 'pending' then 0 when ${documentProposals.state} = 'staged' then 1 else 2 end`.as(
          "group_rank",
        ),
      sourceRank: sql<number>`row_number() over (
        partition by ${documentProposals.documentId}, ${documentProposals.state}
        order by coalesce(${documentProposals.decidedAt}, ${documentProposals.createdAt}) desc, ${documentProposals.id} desc
      )`.as("source_rank"),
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
    .leftJoin(
      proposalBase,
      and(
        eq(proposalBase.documentId, documentProposals.documentId),
        eq(proposalBase.id, documentProposals.baseRevisionId),
      ),
    )
    .leftJoin(
      proposalApplied,
      and(
        eq(proposalApplied.documentId, documentProposals.documentId),
        eq(proposalApplied.id, documentProposals.appliedRevisionId),
      ),
    )
    .leftJoin(
      proposalAttachment,
      and(
        eq(proposalAttachment.taskId, input.taskId),
        eq(proposalAttachment.taskProjectId, host.projectId),
        eq(proposalAttachment.sourceProjectId, documents.projectId),
        eq(proposalAttachment.documentId, documents.id),
        activeDocumentTaskAttachmentSql(proposalAttachment),
      ),
    )
    .where(
      and(
        eq(documentProposals.accountId, host.accountId),
        eq(documentProposals.taskProjectId, host.projectId),
        eq(documentProposals.taskId, input.taskId),
        eq(projects.accountId, host.accountId),
        or(
          eq(documents.projectId, host.projectId),
          isNotNull(proposalAttachment.id),
          effectiveAuthority,
        ),
        or(
          and(eq(documentProposals.state, "pending"), eq(documentProposals.taskCycle, host.cycle)),
          eq(documentProposals.state, "applied"),
          and(eq(documentProposals.state, "staged"), ownStaged),
        ),
        or(
          eq(documents.state, "live"),
          and(
            eq(documents.state, "reserved"),
            inArray(documentProposals.state, ["pending", "staged"]),
            isNull(documentProposals.baseRevisionId),
          ),
        ),
      ),
    )
    .as("sidebar_proposal_candidates");
  const proposalRows = (await db
    .select()
    .from(proposalCandidates)
    .where(eq(proposalCandidates.sourceRank, 1))
    .orderBy(proposalCandidates.groupRank, desc(proposalCandidates.activityAt))
    .limit(limit * 3)) as ProposalCandidateRow[];

  const directRevision = aliasedTable(documentRevisions, "sidebar_direct_revision");
  const directPrevious = aliasedTable(documentRevisions, "sidebar_direct_previous");
  const directAttachment = aliasedTable(taskAttachments, "sidebar_direct_attachment");
  const directCandidates = db
    .select({
      documentId: documents.id,
      projectId: documents.projectId,
      projectSlug: projects.slug,
      documentSeq: documents.seq,
      action: documentChangelog.action,
      title: sql<string>`${directRevision.title}`.as("revision_title"),
      kind: sql<string | null>`${directRevision.kind}`.as("revision_kind"),
      revisionId: sql<string>`${directRevision.id}`.as("revision_id"),
      revisionVersion: sql<number>`${directRevision.version}`.as("revision_version"),
      previousVersion: sql<number | null>`${directPrevious.version}`.as("previous_version"),
      activityAt: documentChangelog.createdAt,
      sourceRank: sql<number>`row_number() over (
        partition by ${documentChangelog.documentIdSnapshot}
        order by ${documentChangelog.createdAt} desc, ${documentChangelog.id} desc
      )`.as("source_rank"),
    })
    .from(documentChangelog)
    .innerJoin(
      documents,
      and(
        eq(documents.id, documentChangelog.documentIdSnapshot),
        eq(documents.projectId, documentChangelog.projectId),
        eq(documents.state, "live"),
      ),
    )
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .innerJoin(
      directRevision,
      and(
        eq(directRevision.projectId, documents.projectId),
        eq(directRevision.documentId, documents.id),
        eq(directRevision.version, documentChangelog.documentVersion),
      ),
    )
    .leftJoin(
      directPrevious,
      and(
        eq(directPrevious.projectId, documents.projectId),
        eq(directPrevious.documentId, documents.id),
        eq(directPrevious.version, sql`${documentChangelog.documentVersion} - 1`),
      ),
    )
    .leftJoin(
      directAttachment,
      and(
        eq(directAttachment.taskId, input.taskId),
        eq(directAttachment.taskProjectId, host.projectId),
        eq(directAttachment.sourceProjectId, documents.projectId),
        eq(directAttachment.documentId, documents.id),
        activeDocumentTaskAttachmentSql(directAttachment),
      ),
    )
    .where(
      and(
        eq(documentChangelog.taskId, input.taskId),
        inArray(documentChangelog.action, ["create", "update", "patch"]),
        eq(projects.accountId, host.accountId),
        or(
          eq(documents.projectId, host.projectId),
          isNotNull(directAttachment.id),
          effectiveAuthority,
        ),
        or(eq(documentChangelog.action, "create"), isNotNull(directPrevious.id)),
      ),
    )
    .as("sidebar_direct_candidates");
  const directRows = (await db
    .select()
    .from(directCandidates)
    .where(eq(directCandidates.sourceRank, 1))
    .orderBy(desc(directCandidates.activityAt))
    .limit(limit)) as DirectCandidateRow[];

  const attachmentRows = await db
    .select({
      documentId: documents.id,
      projectId: documents.projectId,
      projectSlug: projects.slug,
      documentSeq: documents.seq,
      title: documentRevisions.title,
      kind: documentRevisions.kind,
      revisionId: documentRevisions.id,
      revisionVersion: documentRevisions.version,
      activityAt: taskAttachments.updatedAt,
    })
    .from(taskAttachments)
    .innerJoin(
      documents,
      and(
        eq(documents.id, taskAttachments.documentId),
        eq(documents.projectId, taskAttachments.sourceProjectId),
        eq(documents.state, "live"),
      ),
    )
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .innerJoin(
      documentRevisions,
      and(
        eq(documentRevisions.projectId, documents.projectId),
        eq(documentRevisions.documentId, documents.id),
        eq(documentRevisions.id, taskAttachments.consumedRevisionId),
      ),
    )
    .where(
      and(
        eq(taskAttachments.accountId, host.accountId),
        eq(taskAttachments.taskProjectId, host.projectId),
        goal
          ? effectiveGrantIds.length > 0
            ? inArray(taskAttachments.id, effectiveGrantIds)
            : sql`false`
          : eq(taskAttachments.taskId, input.taskId),
        activeDocumentTaskAttachmentSql(taskAttachments),
        eq(projects.accountId, host.accountId),
      ),
    )
    .orderBy(desc(taskAttachments.updatedAt), desc(taskAttachments.id))
    .limit(limit);

  const headBase = aliasedTable(documentRevisions, "sidebar_head_base");
  const headRows = goal
    ? await db
        .select({
          documentId: documents.id,
          projectId: documents.projectId,
          projectSlug: projects.slug,
          documentSeq: documents.seq,
          proposalNumber: documentProposals.number,
          title: documentProposals.title,
          kind: documentProposals.kind,
          baseRevisionId: documentProposals.baseRevisionId,
          baseVersion: sql<number | null>`${headBase.version}`,
          activityAt: goalDocumentHeads.updatedAt,
        })
        .from(goalDocumentHeads)
        .innerJoin(
          documentProposals,
          and(
            eq(documentProposals.id, goalDocumentHeads.proposalId),
            eq(documentProposals.documentId, goalDocumentHeads.documentId),
          ),
        )
        .innerJoin(
          documents,
          and(
            eq(documents.id, goalDocumentHeads.documentId),
            eq(documents.projectId, goalDocumentHeads.documentProjectId),
          ),
        )
        .innerJoin(projects, eq(projects.id, documents.projectId))
        .leftJoin(
          headBase,
          and(
            eq(headBase.documentId, documents.id),
            eq(headBase.id, documentProposals.baseRevisionId),
          ),
        )
        .where(
          and(
            eq(goalDocumentHeads.goalTaskId, goal.goalTaskId),
            eq(goalDocumentHeads.state, "pending"),
            eq(projects.accountId, host.accountId),
            host.kind === "goal"
              ? or(eq(documents.projectId, host.projectId), effectiveAuthority)
              : effectiveAuthority,
          ),
        )
        .orderBy(desc(goalDocumentHeads.updatedAt), desc(goalDocumentHeads.id))
        .limit(limit)
    : [];

  const selected = new Map<string, RankedSidebarItem>();
  for (const row of proposalRows) {
    if (selected.has(row.documentId)) continue;
    const documentRef = formatDocumentRef(row.projectSlug, row.documentSeq);
    if (row.proposalState === "pending" || row.proposalState === "staged") {
      if (row.baseRevisionId !== null && row.baseVersion === null) continue;
      const proposalRef = formatDocumentProposalRef(
        row.projectSlug,
        row.documentSeq,
        row.proposalNumber,
        row.baseVersion,
      );
      selected.set(row.documentId, {
        group: 0,
        documentId: row.documentId,
        item: {
          documentRef,
          projectId: row.projectId,
          title: row.title,
          kind: row.kind,
          status: row.baseRevisionId === null ? "created" : "updated",
          target: { kind: "proposal_diff", proposalRef },
          activityAt: row.activityAt,
        },
      });
      continue;
    }
    if (selected.has(row.documentId)) continue;
    if (row.appliedRevisionId === null || row.appliedVersion === null) continue;
    if (row.baseRevisionId !== null && row.baseVersion === null) continue;
    selected.set(row.documentId, {
      group: 1,
      documentId: row.documentId,
      item: {
        documentRef,
        projectId: row.projectId,
        title: row.title,
        kind: row.kind,
        status: row.baseRevisionId === null ? "created" : "updated",
        target: {
          kind: "revision_diff",
          documentRef,
          fromRef:
            row.baseVersion === null
              ? null
              : formatDocumentRevisionRef(row.projectSlug, row.documentSeq, row.baseVersion),
          toRef: formatDocumentRevisionRef(row.projectSlug, row.documentSeq, row.appliedVersion),
        },
        activityAt: row.activityAt,
      },
    });
  }

  for (const row of directRows) {
    const existing = selected.get(row.documentId);
    if (existing?.group === 0) continue;
    if (existing && existing.item.activityAt >= row.activityAt) continue;
    if (row.action !== "create" && row.previousVersion === null) continue;
    const documentRef = formatDocumentRef(row.projectSlug, row.documentSeq);
    const fromRef =
      row.previousVersion === null
        ? null
        : formatDocumentRevisionRef(row.projectSlug, row.documentSeq, row.previousVersion);
    selected.set(row.documentId, {
      group: 1,
      documentId: row.documentId,
      item: {
        documentRef,
        projectId: row.projectId,
        title: row.title,
        kind: row.kind,
        status: row.action === "create" ? "created" : "updated",
        target: {
          kind: "revision_diff",
          documentRef,
          fromRef,
          toRef: formatDocumentRevisionRef(row.projectSlug, row.documentSeq, row.revisionVersion),
        },
        activityAt: row.activityAt,
      },
    });
  }

  for (const row of headRows) {
    const existing = selected.get(row.documentId);
    if (host.kind === "goal" ? existing?.group === 0 : existing !== undefined) continue;
    if (row.baseRevisionId !== null && row.baseVersion === null) continue;
    selected.set(row.documentId, {
      group: host.kind === "goal" ? 0 : 2,
      documentId: row.documentId,
      item: {
        documentRef: formatDocumentRef(row.projectSlug, row.documentSeq),
        projectId: row.projectId,
        title: row.title,
        kind: row.kind,
        status:
          host.kind === "goal" ? (row.baseRevisionId === null ? "created" : "updated") : "attached",
        target: {
          kind: "proposal_diff",
          proposalRef: formatDocumentProposalRef(
            row.projectSlug,
            row.documentSeq,
            row.proposalNumber,
            row.baseVersion,
          ),
        },
        activityAt: row.activityAt,
      },
    });
  }

  for (const row of attachmentRows) {
    if (selected.has(row.documentId)) continue;
    const documentRef = formatDocumentRef(row.projectSlug, row.documentSeq);
    selected.set(row.documentId, {
      group: 2,
      documentId: row.documentId,
      item: {
        documentRef,
        projectId: row.projectId,
        title: row.title,
        kind: row.kind,
        status: "attached",
        target: {
          kind: "revision",
          documentId: row.documentId,
          revisionId: row.revisionId,
          ref: formatDocumentRevisionRef(row.projectSlug, row.documentSeq, row.revisionVersion),
        },
        activityAt: row.activityAt,
      },
    });
  }

  return [...selected.values()]
    .sort(
      (left, right) =>
        left.group - right.group ||
        right.item.activityAt.getTime() - left.item.activityAt.getTime() ||
        left.item.documentRef.localeCompare(right.item.documentRef),
    )
    .slice(0, limit)
    .map((row) => row.item);
}
