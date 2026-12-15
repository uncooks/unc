import { sql, type SQLWrapper } from "drizzle-orm";
import type { TaskAttachmentKind, taskAttachments } from "./schema";

type AttachmentPredicateColumns = Record<"kind" | "revokedAt" | "originPending", SQLWrapper>;

export type TaskAttachmentRow = typeof taskAttachments.$inferSelect;

/** The index predicate for targeted upserts; pending copies still reserve uniqueness. */
export function taskAttachmentConflictWhereSql(
  table: Pick<AttachmentPredicateColumns, "kind" | "revokedAt">,
  kind: TaskAttachmentKind,
) {
  return sql`${table.kind} = ${kind} AND ${table.revokedAt} IS NULL`.inlineParams();
}

/** A marked, unclassified legacy row is neither authority nor a retention pin. */
export function activeTaskAttachmentSql(
  table: Pick<AttachmentPredicateColumns, "revokedAt" | "originPending">,
) {
  return sql`${table.revokedAt} IS NULL AND NOT ${table.originPending}`;
}

/** Narrow a full row from the document branch, including revoked or pending history. */
export function asDocumentTaskAttachment(row: TaskAttachmentRow) {
  if (
    row.kind !== "document" ||
    row.documentId === null ||
    row.role === null ||
    row.agentAccess === null ||
    row.consumedRevisionId === null ||
    row.firstConsumedRevisionId === null
  ) {
    throw new Error("Expected a complete document attachment row");
  }

  return {
    ...row,
    kind: row.kind,
    documentProjectId: row.sourceProjectId,
    documentId: row.documentId,
    role: row.role,
    agentAccess: row.agentAccess,
    consumedRevisionId: row.consumedRevisionId,
    firstConsumedRevisionId: row.firstConsumedRevisionId,
  };
}

export type DocumentTaskAttachmentRow = ReturnType<typeof asDocumentTaskAttachment>;

/** Narrow identity and revision attachments without conflating citations with local usage. */
export function asWireframeTaskAttachment(row: TaskAttachmentRow) {
  if (
    row.wireframeId === null ||
    row.wireframeRole === null ||
    (row.kind !== "wireframe" && row.kind !== "wireframeRevision")
  ) {
    throw new Error("Expected a complete wireframe attachment row");
  }
  if (row.kind === "wireframeRevision") {
    if (row.wireframeRevisionId === null || row.wireframeRole !== "citation")
      throw new Error("Expected an exact wireframe revision citation");
    return {
      ...row,
      kind: row.kind,
      wireframeId: row.wireframeId,
      wireframeRevisionId: row.wireframeRevisionId,
      wireframeRole: row.wireframeRole,
    };
  }
  if (row.wireframeRevisionId !== null) throw new Error("Expected a wireframe identity attachment");
  return {
    ...row,
    kind: row.kind,
    wireframeId: row.wireframeId,
    wireframeRevisionId: row.wireframeRevisionId,
    wireframeRole: row.wireframeRole,
  };
}

export type WireframeTaskAttachmentRow = ReturnType<typeof asWireframeTaskAttachment>;
