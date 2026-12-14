import { slackRouteDeps } from "@/server/integrations/slack/route-deps";
import { publicHttpResponse } from "@/server/public-error";
import { after } from "next/server";
import { handleSlackEventsRequest } from "@/server/integrations/slack/ingress";

export const runtime = "nodejs";

export async function POST(
  request: Request,
  context: { params: Promise<{ accountIntegrationId: string }> },
) {
  return publicHttpResponse(async () => {
    const { accountIntegrationId } = await context.params;
    return handleSlackEventsRequest(request, accountIntegrationId, slackRouteDeps(after));
  }, "api/integrations/slack/[accountIntegrationId]/events/route.ts");
}
