"use client";

import { createContext, useContext, type ReactNode } from "react";
import { RefHeader } from "@/components/ref-header/ref-header";
import { formatDocumentRef, parseUncRef } from "@/lib/unc-ref";

/**
 * A document rendered inside a ref drawer.
 *
 * The drawer has no header of its own to give a document: what the header
 * says (the title, the title field while editing, Edit, the actions menu, the
 * section strip) is known only to the view that loaded it. So the document
 * views render the drawer's `RefHeader` themselves when this slot is present,
 * and their own page header when it is not.
 */
export interface DocumentHeaderSlot {
  /** Rendered right under the header, in every state: the drawer's Details panel. */
  belowHeader?: ReactNode;
  /**
   * The drawer was opened on one exact revision: its ref is that revision's,
   * even while it is the current one. Otherwise a current revision is named by
   * the document ref.
   */
  exactRevision?: boolean;
}

export const DocumentHeaderSlotContext = createContext<DocumentHeaderSlot | null>(null);
DocumentHeaderSlotContext.displayName = "DocumentHeaderSlot";

export function useDocumentHeaderSlot(): DocumentHeaderSlot | null {
  return useContext(DocumentHeaderSlotContext);
}

/** The document ref behind a revision ref, or `undefined` while the revision names none. */
export function documentRefOfRevision(revisionRef: string): string | undefined {
  const parsed = parseUncRef(revisionRef);
  return parsed?.kind === "documentRevision"
    ? formatDocumentRef(parsed.projectSlug, parsed.documentSequence)
    : undefined;
}

/**
 * The header and Details panel of a document drawer that has no document yet:
 * loading, missing, failed. Kind-only, so "Document" is its accessible title,
 * and the ref is the href the drawer was opened from, if any.
 */
export function DocumentFallbackHeader({ slot }: { slot: DocumentHeaderSlot }) {
  return (
    <>
      <RefHeader surface="drawer" kind="document" kindLabel="Document" />
      {slot.belowHeader}
    </>
  );
}
