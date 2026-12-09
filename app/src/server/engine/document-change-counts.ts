/**
 * Line change counts for a document proposal or revision against its base.
 * The base is resolved separately and passed in, so a caller can compare
 * against another base (the live document, a provider copy) without changing
 * the count.
 */
import { and, eq } from "drizzle-orm";
import { diffLines } from "diff";
import type { AppDb } from "@/server/db/client";
import { documentRevisions } from "@/server/db/schema";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

export interface DocumentLineChanges {
  added: number;
  removed: number;
}

export interface DocumentChangeBase {
  change: "created" | "updated";
  /** Null when the change creates the document. */
  baseBody: string | null;
}

/** A trailing newline on every line keeps an appended line from reading as an edit of the last one. */
function withTerminator(text: string): string {
  return text === "" || text.endsWith("\n") ? text : `${text}\n`;
}

/** Added and removed line counts of `body` against `baseBody`; a null base counts every line as added. */
export function countDocumentLineChanges(
  baseBody: string | null,
  body: string,
): DocumentLineChanges {
  let added = 0;
  let removed = 0;
  for (const change of diffLines(withTerminator(baseBody ?? ""), withTerminator(body))) {
    if (change.added) added += change.count;
    else if (change.removed) removed += change.count;
  }
  return { added, removed };
}

/**
 * A null base revision means the change creates the document. A proposal
 * carries its own base; a Result revision item carries the base frozen at
 * submission.
 */
export async function loadDocumentChangeBase(
  db: AppDb | Tx,
  change: { documentId: string; baseRevisionId: string | null },
): Promise<DocumentChangeBase | null> {
  if (change.baseRevisionId === null) return { change: "created", baseBody: null };
  const [base] = await db
    .select({ body: documentRevisions.canonicalMarkdown })
    .from(documentRevisions)
    .where(
      and(
        eq(documentRevisions.documentId, change.documentId),
        eq(documentRevisions.id, change.baseRevisionId),
      ),
    )
    .limit(1);
  return base ? { change: "updated", baseBody: base.body } : null;
}
