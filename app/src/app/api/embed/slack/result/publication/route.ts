import {
  handleSlackReviewPublication,
  slackReviewPreflight,
} from "@/server/integrations/slack/review-capability-http";

export const dynamic = "force-dynamic";

export function POST(request: Request) {
  return handleSlackReviewPublication(request);
}

export function OPTIONS(request: Request) {
  return slackReviewPreflight(request);
}
