import { logRoutingDiagnostic } from "@/server/integrations/routing/diagnostics";
import { handleInboundWebhook } from "@/server/integrations/webhook/handler";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ endpointId: string }> },
): Promise<Response> {
  try {
    const { endpointId } = await params;
    return await handleInboundWebhook(request, endpointId);
  } catch {
    logRoutingDiagnostic({
      stage: "webhook_route",
      code: "unexpected_failure",
      reason: "ingress_failed",
    });
    return Response.json(
      { error: "internal_error" },
      {
        status: 500,
        headers: { "cache-control": "no-store" },
      },
    );
  }
}
