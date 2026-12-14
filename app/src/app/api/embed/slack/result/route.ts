import {
  handleSlackReviewView,
  slackReviewPreflight,
} from "@/server/integrations/slack/review-capability-http";

export const dynamic = "force-dynamic";

/** Review data for one Slack review capability. `Authorization: Bearer <token>`. */
export function GET(request: Request) {
  return handleSlackReviewView(request);
}

export function OPTIONS(request: Request) {
  return slackReviewPreflight(request);
}
