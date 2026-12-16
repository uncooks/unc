"use client";

import { createContext, useContext } from "react";
import type { PlanComment } from "@/lib/plan-comments";

/**
 * The comment host a diagram's expanded view reports to: the `PlanReview`
 * around the inline diagram. The dialog draws a clone of the diagram, so it
 * anchors nothing of its own — a comment made there is anchored to the same
 * labels in the inline diagram, through `add`, and lives in the host's list.
 */
export interface DiagramCommentHost {
  comments: readonly PlanComment[];
  /** The inline Range the host anchored `id` to; null for a navigator-only draft. */
  rangeOf: (id: string) => Range | null;
  /**
   * Anchors a new comment to `range`, which lies in the host's prose. Returns
   * its id, or null when the host refused (an upload holding the surface).
   */
  add: (range: Range, quote: string) => string | null;
  edit: (id: string, body: string) => void;
  appendUpload?: (id: string, markdown: string) => void;
  /** A keystroke-level body change: also the live text the host's upload ownership reads. */
  draft: (id: string, body: string) => void;
  remove: (id: string) => void;
  /** The card closed: the host no longer holds its live text. */
  release: () => void;
  /** True while an upload holds the open card: no switching, closing or replacing. */
  holdSwitch: () => boolean;
  uploading: boolean;
  /** The host's batch is sending: cards are read-only and Save waits. */
  pending: boolean;
}

const Context = createContext<DiagramCommentHost | null>(null);

export const DiagramCommentProvider = Context.Provider;

/** Null outside a commentable `PlanReview`: the expanded diagram is view-only there. */
export function useDiagramCommentHost(): DiagramCommentHost | null {
  return useContext(Context);
}
