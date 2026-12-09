import { and, eq, isNull, type SQL } from "drizzle-orm";
import { resultItems } from "@/server/db/schema";

/** The exact (base, revision) pair a Result `document_revision` item froze at submission. */
export interface ResultRevisionItemPair {
  toRevisionId: string;
  /** Null when the item's document was created by the task. */
  fromRevisionId: string | null;
}

/**
 * Matches the `result_items` row whose revision and frozen base are exactly
 * this pair. Diff reads and comments under a Result context accept no other
 * pair for a revision item.
 */
export function resultRevisionItemMatch(pair: ResultRevisionItemPair): SQL {
  const match = and(
    eq(resultItems.registeredType, "document_revision"),
    eq(resultItems.documentRevisionId, pair.toRevisionId),
    pair.fromRevisionId === null
      ? isNull(resultItems.baseDocumentRevisionId)
      : eq(resultItems.baseDocumentRevisionId, pair.fromRevisionId),
  );
  if (!match) throw new Error("Result revision item match is empty");
  return match;
}
