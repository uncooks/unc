import { createTwoFilesPatch } from "diff";
import type { AppDb } from "@/server/db/client";
import { McpToolError } from "@/server/engine/delivery";
import {
  loadExactDocumentSnapshotById,
  authorizeRuntimeExactDocumentSource,
  resolveAuthorizedExactDocumentSnapshot,
  type ExactDocumentSnapshot,
  type RuntimeDocumentSourceOwner,
} from "@/server/engine/document-snapshots";
import { parseDocumentTaskRefSource } from "@/lib/unc-ref";
import type { ResolvedMcpSession } from "@/server/mcp/session";

export interface DocumentDiffInput {
  ref: string;
  against?: string;
}

export interface ResolvedDocumentDiff {
  documentRef: string;
  fromRef: string | null;
  toRef: string;
  body: string;
  fromSource: { kind: "document_revision" | "document_proposal"; id: string } | null;
  toSource: { kind: "document_revision" | "document_proposal"; id: string };
  /** Private operands. A runtime diff re-renders them with body uploads rewritten. */
  from: ExactDocumentSnapshot | null;
  to: ExactDocumentSnapshot;
}

function privateSource(snapshot: ExactDocumentSnapshot) {
  return { kind: snapshot.sourceKind, id: snapshot.sourceId } as const;
}

function renderBodyPatch(fromRef: string | null, toRef: string, before: string, after: string) {
  const patch = createTwoFilesPatch(fromRef ?? "empty", toRef, before, after, "", "");
  const header = patch.indexOf("--- ");
  if (header < 0) throw new Error("document body diff has no unified header");
  return patch.slice(header).trimEnd();
}

export type ChangedDocumentField =
  | {
      field: "title";
      before: string;
      after: string;
    }
  | {
      field: "kind";
      before: string | null;
      after: string | null;
    }
  | {
      field: "body";
      before: string;
      after: string;
      patch: string;
    };

/** Changed fields in stable drawer order. An empty array means the snapshots match. */
export function changedDocumentFields(
  from: ExactDocumentSnapshot | null,
  to: ExactDocumentSnapshot,
): ChangedDocumentField[] {
  const fields: ChangedDocumentField[] = [];
  if ((from?.title ?? "") !== to.title) {
    fields.push({ field: "title", before: from?.title ?? "", after: to.title });
  }
  if ((from?.kind ?? null) !== to.kind) {
    fields.push({ field: "kind", before: from?.kind ?? null, after: to.kind });
  }
  if ((from?.body ?? "") !== to.body) {
    fields.push({
      field: "body",
      before: from?.body ?? "",
      after: to.body,
      patch: renderBodyPatch(from?.ref ?? null, to.ref, from?.body ?? "", to.body),
    });
  }
  return fields;
}

export function renderChangedFieldsDocumentDiff(
  from: ExactDocumentSnapshot | null,
  to: ExactDocumentSnapshot,
): string {
  const lines = [`document: ${to.documentRef}`, `from: ${from?.ref ?? "empty"}`, `to: ${to.ref}`];
  const fields = changedDocumentFields(from, to);
  for (const field of fields) {
    if (field.field === "title") {
      lines.push(`title-before: ${field.before}`, `title-after: ${field.after}`);
    } else if (field.field === "kind") {
      lines.push(`kind-before: ${field.before ?? ""}`, `kind-after: ${field.after ?? ""}`);
    } else {
      lines.push(field.patch);
    }
  }
  if (fields.length === 0) lines.push("no changes");
  return `${lines.join("\n")}\n`;
}

async function resolveDefaultOrigin(
  db: AppDb,
  session: ResolvedMcpSession,
  to: ExactDocumentSnapshot,
): Promise<ExactDocumentSnapshot | null> {
  if (to.sourceKind !== "document_proposal") {
    throw new McpToolError("diff_document requires against for a document revision");
  }
  if (to.baseRevisionId === null) return null;
  const base = await loadExactDocumentSnapshotById(db, {
    kind: "document_revision",
    id: to.baseRevisionId,
  });
  if (!base || base.documentId !== to.documentId) {
    throw new McpToolError("document proposal base revision is unavailable");
  }
  // Re-run the public exact resolver so the same current authority gate applies
  // to both the proposal and its approved origin.
  const parsed = parseDocumentTaskRefSource(base.ref);
  if (!parsed) throw new McpToolError("document proposal base revision is unavailable");
  return resolveAuthorizedExactDocumentSnapshot(db, session, parsed);
}

export async function resolveDocumentDiff(
  db: AppDb,
  session: ResolvedMcpSession,
  input: DocumentDiffInput,
): Promise<ResolvedDocumentDiff> {
  const toParsed = parseDocumentTaskRefSource(input.ref);
  if (!toParsed) {
    throw new McpToolError("diff_document requires an exact document revision or proposal ref");
  }
  const to = await resolveAuthorizedExactDocumentSnapshot(db, session, toParsed);
  let from: ExactDocumentSnapshot | null;
  if (input.against === undefined) {
    from = await resolveDefaultOrigin(db, session, to);
  } else {
    const fromParsed = parseDocumentTaskRefSource(input.against);
    if (!fromParsed) {
      throw new McpToolError(
        "diff_document against must be an exact document revision or proposal ref",
      );
    }
    if (
      fromParsed.projectSlug !== toParsed.projectSlug ||
      fromParsed.documentSequence !== toParsed.documentSequence
    ) {
      throw new McpToolError("document diff operands must identify the same document");
    }
    from = await resolveAuthorizedExactDocumentSnapshot(db, session, fromParsed);
  }
  if (from !== null && from.documentId !== to.documentId) {
    throw new McpToolError("document diff operands must identify the same document");
  }
  return {
    documentRef: to.documentRef,
    fromRef: from?.ref ?? null,
    toRef: to.ref,
    body: renderChangedFieldsDocumentDiff(from, to),
    fromSource: from === null ? null : privateSource(from),
    toSource: privateSource(to),
    from,
    to,
  };
}

export async function authorizeRuntimeDocumentDiffSource(
  db: AppDb,
  input: RuntimeDocumentSourceOwner & {
    fromSource: { kind: "document_revision" | "document_proposal"; id: string } | null;
    toSource: { kind: "document_revision" | "document_proposal"; id: string };
  },
): Promise<{ body: string; sequence: number } | null> {
  const to = await authorizeRuntimeExactDocumentSource(db, {
    ...input,
    source: input.toSource,
  });
  if (!to) return null;
  const from =
    input.fromSource === null
      ? null
      : await authorizeRuntimeExactDocumentSource(db, {
          ...input,
          source: input.fromSource,
        });
  if (input.fromSource !== null && !from) return null;
  if (from !== null && from.documentId !== to.documentId) return null;
  return {
    body: renderChangedFieldsDocumentDiff(from, to),
    sequence: to.sequence,
  };
}
