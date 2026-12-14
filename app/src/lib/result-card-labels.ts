/**
 * Readable Result card statuses, shared by the Slack card renderer and the
 * Slack review embed. Client-safe: no server imports beyond types.
 */
import type {
  ResultCardPublishStatus,
  ResultCardStatus,
} from "@/server/integrations/slack/result-card-types";

export const RESULT_CARD_STATUS_LABELS: Record<ResultCardStatus, string> = {
  submitted: "Submitted",
  approved_awaiting_goal: "Approved — awaiting goal integration",
  validating: "Validating",
  validation_unavailable: "Validation unavailable",
  validation_cancelled: "Ready for review",
  validation_failed: "Validation failed",
  ready_for_review: "Ready for review",
  changes_requested: "Changes requested",
  document_application_pending: "Applying changes",
  accepted: "Accepted",
  cancelled: "Cancelled",
};

export const RESULT_CARD_PUBLISH_STATUS_LABELS: Record<ResultCardPublishStatus, string> = {
  publishing: "Publishing to Canvas",
  published: "Published to Canvas",
  failed: "Canvas publish failed",
};

/**
 * What the Slack review embed shows: a card status, or `invalidated` for an
 * attempt whose frozen inputs changed. The web Result surfaces use the same label.
 */
export type SlackReviewStatus = ResultCardStatus | "invalidated";

export const SLACK_REVIEW_STATUS_LABELS: Record<SlackReviewStatus, string> = {
  ...RESULT_CARD_STATUS_LABELS,
  invalidated: "Invalidated",
};

export const RESULT_CANVAS_REFUSAL_LABELS = {
  conflicting_canvas_installations: "Couldn't publish. Try again.",
  incompatible_canvas_binding: "Couldn't publish to this destination. Try again.",
} as const;

export function resultPublicationFailureLabel(reason: string | null | undefined): string | null {
  switch (reason) {
    case "conflicting_canvas_installations":
      return RESULT_CANVAS_REFUSAL_LABELS.conflicting_canvas_installations;
    case "incompatible_canvas_binding":
      return RESULT_CANVAS_REFUSAL_LABELS.incompatible_canvas_binding;
    default:
      return reason ? "Couldn't publish. Try again." : null;
  }
}
