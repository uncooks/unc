import {
  handleSlackReviewDecision,
  slackReviewPreflight,
} from "@/server/integrations/slack/review-capability-http";

export const dynamic = "force-dynamic";

/** Accept or request changes with one Slack review capability. `Authorization: Bearer <token>`. */
export function POST(request: Request) {
  return handleSlackReviewDecision(request);
}

export function OPTIONS(request: Request) {
  return slackReviewPreflight(request);
}
