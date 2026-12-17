import { sql, type SQLWrapper } from "drizzle-orm";
import { documentObservations, taskAttachments, type TaskAttachmentKind } from "./schema";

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

/** Document read, sync, and consumption authority excludes generic citations and migration staging. */
export function activeDocumentTaskAttachmentSql(table: AttachmentPredicateColumns) {
  return sql`${taskAttachmentConflictWhereSql(table, "document")} AND NOT ${table.originPending}`;
}

/** Observation grants keep the exact provider observation and its backing chain readable. */
export function activeObservationAttachmentSql() {
  return sql`${taskAttachmentConflictWhereSql(taskAttachments, "observation")} AND NOT ${taskAttachments.originPending}`;
}

/** Ordinary delete and release policy count both direct grants and observation citations. */
export function documentAttachmentPinsSql(
  documentId: SQLWrapper | string,
  excludingTaskIds: readonly string[] = [],
) {
  const outsideDeletion = excludingTaskIds.length
    ? sql`AND ${taskAttachments.taskId} NOT IN (${sql.join(
        excludingTaskIds.map((id) => sql`${id}`),
        sql`, `,
      )})`
    : sql``;
  // Keep the two probes correlated to the candidate identity. An EXISTS
  // under the OR can become a hash of the entire active attachment branch.
  return sql`(
    (
      SELECT true FROM ${taskAttachments}
      WHERE ${taskAttachments.documentId} = ${documentId}
        AND ${activeDocumentTaskAttachmentSql(taskAttachments)} ${outsideDeletion}
      LIMIT 1
    ) IS NOT NULL OR (
      SELECT true FROM ${taskAttachments}
      WHERE ${taskAttachments.observationDocumentId} = ${documentId}
        AND ${activeObservationAttachmentSql()} ${outsideDeletion}
      LIMIT 1
    ) IS NOT NULL
  )`;
}

/** A cited observation cannot survive loss of its particular binding. */
export function observationAttachmentPinsBindingSql(bindingId: SQLWrapper | string) {
  return sql`EXISTS (
    SELECT 1 FROM ${documentObservations}
    JOIN ${taskAttachments}
      ON ${taskAttachments.observationId} = ${documentObservations.id}
      AND ${taskAttachments.sourceProjectId} = ${documentObservations.projectId}
      AND ${taskAttachments.observationDocumentId} = ${documentObservations.documentId}
    WHERE ${documentObservations.bindingId} = ${bindingId}
      AND ${activeObservationAttachmentSql()}
  )`;
}
