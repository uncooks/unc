import { handleKbsResource } from "@/server/kbs/kbs-endpoint";
export const runtime = "nodejs";
export async function GET(
  request: Request,
  context: { params: Promise<{ accountId: string; tag: string }> },
): Promise<Response> {
  const { accountId, tag } = await context.params;
  return handleKbsResource(request, accountId, tag);
}
