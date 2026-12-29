import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { getDb } from "@/server/db/client";
import { authenticateMcpSession } from "@/server/mcp/auth-request";
import { registerMcpTools } from "@/server/mcp/register-tools";
import { withSpan, recordError, recordRejection, asError } from "@/server/tracing";
import { INTERNAL_SERVER_ERROR_MESSAGE } from "@/server/public-error";
import { mcpInvocationScopeKind } from "@/server/mcp/command-id";
import { isJsonObject, type JsonValue } from "@/lib/json-value";
import { CLIENT_MCP_INSTRUCTIONS } from "@/server/mcp/instructions";
import type { ResolvedMcpSession } from "@/server/mcp/session";

// Positive caches for the worker memory guards, keyed by numeric agent ID.
// Each `mem` call may land on any replica, so the durable evidence is shared:
// journaled `get_memory` events (read-before-write) and
// `agents.memory_save_reflected_at` (first-save reflection). See
// `engine/memory/agent-guards.ts`; these sets only skip that lookup.
const agentLoadedMemories = new Map<number, Set<string>>();
const agentSaveReflected = new Set<number>();

export const corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, mcp-session-id, mcp-protocol-version, Accept",
  "Access-Control-Expose-Headers": "mcp-session-id, mcp-protocol-version",
};

function withCors(res: Response): Response {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(corsHeaders)) {
    h.set(k, v);
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

/** The SDK also emits protocol errors outside tool callbacks, e.g. tools/list. */
async function safeProtocolResponse(res: Response): Promise<Response> {
  if (!res.headers.get("content-type")?.includes("application/json")) return res;
  const body = (await res.clone().json()) as JsonValue;
  const changed = { value: false };
  const sanitize = (value: JsonValue): JsonValue => {
    if (!isJsonObject(value)) return value;
    const error = value.error;
    if (error === undefined || !isJsonObject(error) || error.code !== -32603) return value;
    console.error("[mcp] protocol failure:", value.error);
    changed.value = true;
    return {
      jsonrpc: "2.0",
      id: value.id ?? null,
      error: { code: -32603, message: INTERNAL_SERVER_ERROR_MESSAGE },
    };
  };
  const safe = Array.isArray(body) ? body.map(sanitize) : sanitize(body);
  if (!changed.value) return res;
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify(safe), { status: res.status, headers });
}

export function mcpOptionsResponse(): Response {
  return new Response(null, { status: 204, headers: corsHeaders });
}

/// This endpoint has NO server→client notification stream, so a Streamable-HTTP
/// GET must be refused rather than accepted. Every request below builds a fresh
/// McpServer + transport and drops it on return; the standalone SSE stream a GET
/// opens is owned by that discarded transport, so nothing can ever write to it.
/// Accepting the GET therefore hands back a permanently silent body — and since
/// Next.js withholds response headers until the first chunk is written
/// (`pipe-readable.ts`), the caller never even sees a response head. The runtime's
/// MCP proxy would then block on it for its full 120s `read_timeout` and surface
/// an opaque 502 to the agent, once per stream attempt. Server→client push
/// reaches agents over the runtime WebSocket, not over MCP.
function mcpMethodNotAllowedResponse(): Response {
  return withCors(
    new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: "Method not allowed: this endpoint has no server-initiated SSE stream.",
        },
        id: null,
      }),
      {
        status: 405,
        headers: { Allow: "POST, DELETE", "Content-Type": "application/json" },
      },
    ),
  );
}

/**
 * True when this body is (or contains) the `initialize` handshake.
 *
 * The session id we hand back becomes MCP command identity, so it may only be
 * minted here: a client adopts `mcp-session-id` off ANY response, so minting one
 * on a `tools/call` response would give that call's own retry a different
 * identity than the call itself had. At the handshake there is no invocation in
 * flight yet.
 */
function isInitializeBody(bodyText: string): boolean {
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(bodyText) as JsonValue;
  } catch {
    return false;
  }
  const elements = Array.isArray(parsed) ? parsed : [parsed];
  return elements.some((el) => isJsonObject(el) && el.method === "initialize");
}

/**
 * The server every MCP connection talks to: identity, capabilities and, for
 * client MCP (PAT) sessions only, the server instructions. The generated tool
 * catalogue builds its listing on this same server.
 */
export function createMcpServer(session: Pick<ResolvedMcpSession, "source">): McpServer {
  return new McpServer(
    { name: "unc-control-plane", version: "0.1.0" },
    {
      capabilities: { tools: {} },
      ...(session.source === "client_mcp" ? { instructions: CLIENT_MCP_INSTRUCTIONS } : {}),
    },
  );
}

export async function handleMcpRequest(request: Request): Promise<Response> {
  if (request.method === "GET") {
    return mcpMethodNotAllowedResponse();
  }
  return withSpan("mcp.request", { "http.method": request.method }, async (span) => {
    try {
      const auth = await authenticateMcpSession(request);
      if ("errorCode" in auth) {
        // An expected refusal, e.g. `stale_execution_generation` when a parked
        // agent's MCP client tears its session down.
        recordRejection(span, auth.errorCode, { "http.status_code": auth.status });
        console.warn(
          `[mcp] auth rejected ${auth.errorCode} ${request.method} (${String(auth.status)})`,
        );
        return withCors(
          new Response(JSON.stringify({ error: auth.errorCode }), { status: auth.status }),
        );
      }
      const { session } = auth;

      const db = getDb();

      span.setAttributes({
        "mcp.task_id": session.taskId,
        "mcp.agent_id": String(session.agentId),
        "mcp.project_id": session.projectId,
        "mcp.task_kind": session.taskKind,
        "mcp.source": session.source,
        "mcp.invocation.scope_kind": mcpInvocationScopeKind(session.invocationScope),
      });

      const transport = new WebStandardStreamableHTTPServerTransport({
        enableJsonResponse: true,
      });
      const server = createMcpServer(session);

      let loadedMemoryIds = agentLoadedMemories.get(session.agentId);
      if (!loadedMemoryIds) {
        loadedMemoryIds = new Set<string>();
        agentLoadedMemories.set(session.agentId, loadedMemoryIds);
      }
      const requestedClient = request.headers.get("x-unc-client");
      const client = requestedClient === "mem" ? requestedClient : null;
      session.presentation =
        requestedClient === "mem" || requestedClient === "doc" ? "machine" : "text";
      await registerMcpTools(server, db, session, loadedMemoryIds, {
        ...(client !== null ? { client } : {}),
        presentation: session.presentation,
        documentClient: requestedClient === "doc" && session.source === "runtime",
        coordinationClient:
          session.source === "runtime" &&
          (requestedClient === "workers" || requestedClient === "todos")
            ? requestedClient
            : null,
        saveReflected: agentSaveReflected,
      });
      await server.connect(transport);

      // A request that already carries a session id is passed straight through —
      // the steady state, and no body copy. Only a header-less POST is buffered,
      // to see whether it is the handshake that earns a minted id.
      let forwarded = request;
      let mintedSessionId: string | null = null;
      if (session.invocationScope.mcpSessionId === null && request.method === "POST") {
        const bodyText = await request.text();
        if (isInitializeBody(bodyText)) mintedSessionId = randomUUID();
        forwarded = new Request(request.url, {
          method: request.method,
          headers: request.headers,
          body: bodyText,
        });
      }

      const res = await safeProtocolResponse(await transport.handleRequest(forwarded));
      if (mintedSessionId === null) return withCors(res);
      const headers = new Headers(res.headers);
      headers.set("mcp-session-id", mintedSessionId);
      return withCors(
        new Response(res.body, { status: res.status, statusText: res.statusText, headers }),
      );
    } catch (error) {
      recordError(span, asError(error), "MCP request failed");
      return withCors(
        Response.json(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32603, message: INTERNAL_SERVER_ERROR_MESSAGE },
          },
          { status: 500 },
        ),
      );
    }
  });
}
