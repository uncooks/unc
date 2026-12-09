import { handleMcpRequest, mcpOptionsResponse } from "@/server/mcp/handler";

export const runtime = "nodejs";

export function OPTIONS(): Response {
  return mcpOptionsResponse();
}

// Kept exported so the handler can answer with a JSON-RPC 405 + `Allow` header
// rather than Next's bodiless method-not-allowed default. There is no
// server-initiated SSE stream here — see `mcpMethodNotAllowedResponse`.
export async function GET(request: Request): Promise<Response> {
  return handleMcpRequest(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleMcpRequest(request);
}

export async function DELETE(request: Request): Promise<Response> {
  return handleMcpRequest(request);
}
