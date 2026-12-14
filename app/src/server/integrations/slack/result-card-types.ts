import type { SlackCanvasPublicationRefusalCode } from "@/server/db/json-types";
import type { SlackPerson } from "./attribution";

/** Card status, derived at render time from attempt state, validation and document application. */
export const resultCardStatuses = [
  "submitted",
  "approved_awaiting_goal",
  "validating",
  "validation_unavailable",
  /** A project member ended the round: reads as ready, acts as `validation_unavailable`. */
  "validation_cancelled",
  "validation_failed",
  "ready_for_review",
  "changes_requested",
  "document_application_pending",
  "accepted",
  "cancelled",
] as const;
export type ResultCardStatus = (typeof resultCardStatuses)[number];

/**
 * Per-document Canvas publish status of a proposal document on an accepted
 * Result whose accept asked to publish (`loadResultPublishStatuses`); null
 * otherwise.
 */
export type ResultCardPublishStatus = "publishing" | "published" | "failed";

export interface ResultCardDocument {
  documentId: string;
  title: string;
  change: "created" | "updated";
  added: number;
  removed: number;
  publishStatus: ResultCardPublishStatus | null;
  publishFailureReason?: SlackCanvasPublicationRefusalCode | null;
}

export interface ResultCardView {
  cardId: string;
  attemptId: string;
  attemptNumber: number;
  taskRef: string;
  taskTitle: string;
  /** Public task URL with the Result panel open; the Work Object links here. */
  taskUrl: string;
  status: ResultCardStatus;
  canMemberApprove?: boolean;
  /**
   * A member may Accept the attempt now, by the decisions the review embed
   * offers. A Result owing a pull request waits for it and for its validation.
   */
  memberAcceptAvailable: boolean;
  /**
   * Accept may also publish the attempt's documents: they are publishable for
   * any member. The press checks the member's own destinations.
   */
  memberPublishAvailable: boolean;
  hasDocumentProposals: boolean;
  documents: readonly ResultCardDocument[];
  refId: string;
  /** The attempt's summary, shown first in the card description. */
  summary: string;
  /** Who accepted the attempt; set only for status `accepted` with a member acceptor. */
  acceptedBy: SlackPerson | null;
  /** Active live-Canvas consent, independently revocable after acceptance. */
  /** Present only on the exact owner-private origin card. */
  disclosure?: {
    ownerUserId: string;
    state: "available" | "shared" | "revoked" | "excluded";
    exclusion?: string;
  };
}
