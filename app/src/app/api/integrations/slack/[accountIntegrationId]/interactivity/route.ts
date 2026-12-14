import { slackRouteDeps } from "@/server/integrations/slack/route-deps";
import { publicHttpResponse } from "@/server/public-error";
import { slackCompletionObserver } from "@/server/integrations/slack/e2e-completion";
import { after } from "next/server";
import { handleSlackInteractivityRequest } from "@/server/integrations/slack/ingress";

export const runtime = "nodejs";

export async function POST(
  request: Request,
  context: { params: Promise<{ accountIntegrationId: string }> },
) {
  return publicHttpResponse(async () => {
    const { accountIntegrationId } = await context.params;
    // Same dependencies as the events route.
    return handleSlackInteractivityRequest(request, accountIntegrationId, {
      ...slackRouteDeps(after),
      interactivityCompletion: slackCompletionObserver(request, accountIntegrationId),
    });
  }, "api/integrations/slack/[accountIntegrationId]/interactivity/route.ts");
}
