import { inArray, sql } from "drizzle-orm";

/** All-state staging provenance and base/parent ancestry; applied sources are public. */
export function goalPrivateDocumentProposalsSql(input: {
  documentId?: string;
  proposalId?: string;
  goalTaskIds?: string[];
}) {
  return sql`
      WITH RECURSIVE staged_lineage AS (
        SELECT h.goal_task_id, p.id, p.base_proposal_id FROM goal_document_heads h
        JOIN document_proposals p ON p.id = h.proposal_id
        WHERE ${input.documentId === undefined ? sql`TRUE` : sql`h.document_id = ${input.documentId}`}
          AND ${input.goalTaskIds === undefined ? sql`TRUE` : inArray(sql`h.goal_task_id`, input.goalTaskIds)}
        UNION
        SELECT l.goal_task_id, p.id, p.base_proposal_id FROM staged_lineage l
        JOIN document_proposals p ON p.id = l.base_proposal_id
      ), staged_provenance AS (
        SELECT goal_task_id, id FROM staged_lineage
        UNION
        SELECT e.task_id, e.payload->>'proposalId' FROM events e
        WHERE e.event_type = 'GoalDocumentProposalStaged'
          AND ${input.documentId === undefined ? sql`TRUE` : sql`e.payload->>'documentId' = ${input.documentId}`}
          AND ${input.goalTaskIds === undefined ? sql`TRUE` : inArray(sql`e.task_id`, input.goalTaskIds)}
      ), source_lineage AS (
        SELECT p.id AS source_id, p.document_id, p.id, p.base_proposal_id, p.parent_proposal_id FROM document_proposals p
        WHERE ${input.proposalId === undefined ? sql`TRUE` : sql`p.id = ${input.proposalId}`}
          AND p.document_id IN (
            SELECT staged.document_id FROM staged_provenance s
            JOIN document_proposals staged ON staged.id = s.id
          )
          AND NOT (p.state = 'applied' AND p.applied_revision_id IS NOT NULL)
        UNION
        SELECT l.source_id, l.document_id, p.id, p.base_proposal_id, p.parent_proposal_id FROM source_lineage l
        JOIN document_proposals p ON p.id IN (l.base_proposal_id, l.parent_proposal_id)
        WHERE p.document_id = l.document_id
      )
      SELECT DISTINCT s.goal_task_id, l.source_id AS proposal_id, l.document_id FROM staged_provenance s
      JOIN source_lineage l ON l.id = s.id
      WHERE ${input.goalTaskIds === undefined ? sql`TRUE` : inArray(sql`s.goal_task_id`, input.goalTaskIds)}
  `;
}
