import { getDb } from "@/server/db/client";
import { getMcpJwtSecret, verifyMcpJwt } from "@/server/mcp/auth";
import { isPat } from "@/server/mcp/pat";
import { parseDocumentInvocationCallId, type DocumentInvocationId } from "@/server/mcp/command-id";
import {
  McpSessionError,
  resolveMcpSession,
  resolvePatSession,
  type ResolvedMcpSession,
} from "@/server/mcp/session";

/**
 * Result of {@link authenticateMcpSession}: either the resolved session, or an
 * error code + HTTP status the caller maps onto its response / tracing span.
 */
export type McpAuthResult =
  | { session: ResolvedMcpSession }
  | { errorCode: string; status: 401 | 403 };

/**
 * Attach the request half of the invocation scope.
 *
 * `x-unc-mcp-call-id` is the runtime MCP proxy's id for one logical tool call —
 * the strongest identity available, because the proxy knows whether the previous
 * response for that JSON-RPC id was delivered. `mcp-session-id` is the client's
 * own connection, minted by `handleMcpRequest` at the handshake. See
 * `command-id.ts`.
 */
function withInvocationScope(session: ResolvedMcpSession, request: Request): McpAuthResult {
  const runtimeCallId = request.headers.get("x-unc-mcp-call-id");
  const mcpSessionId = request.headers.get("mcp-session-id");
  let verifiedDocumentInvocationId: DocumentInvocationId | null = null;
  if (runtimeCallId?.startsWith("doc:")) {
    const invocationId = parseDocumentInvocationCallId(runtimeCallId);
    if (
      invocationId === null ||
      session.source !== "runtime" ||
      request.headers.get("x-unc-client") !== "doc"
    ) {
      return { errorCode: "invalid_doc_invocation_scope", status: 403 };
    }
    verifiedDocumentInvocationId = invocationId;
  }
  if (!runtimeCallId && !mcpSessionId) return { session };
  return {
    session: {
      ...session,
      invocationScope: {
        ...session.invocationScope,
        verifiedDocumentInvocationId,
        ...(runtimeCallId ? { runtimeCallId } : {}),
        ...(mcpSessionId ? { mcpSessionId } : {}),
      },
    },
  };
}

/** Authenticate unc MCP requests with a PAT or an execution-bound session JWT. */
export async function authenticateMcpSession(request: Request): Promise<McpAuthResult> {
  const auth = request.headers.get("authorization");
  if (!auth?.startsWith("Bearer ")) {
    return { errorCode: "missing_bearer_token", status: 401 };
  }
  const token = auth.slice("Bearer ".length).trim();
  if (!token) {
    return { errorCode: "empty_token", status: 401 };
  }

  const db = getDb();

  if (isPat(token)) {
    const patSession = await resolvePatSession(db, token);
    if (!patSession) {
      return { errorCode: "invalid_token", status: 401 };
    }
    return withInvocationScope(patSession, request);
  }

  let claims;
  try {
    claims = await verifyMcpJwt(token, getMcpJwtSecret());
  } catch {
    return { errorCode: "invalid_token", status: 401 };
  }

  try {
    const session = await resolveMcpSession(db, claims);
    return withInvocationScope(session, request);
  } catch (e) {
    if (e instanceof McpSessionError) {
      return { errorCode: e.code, status: 403 };
    }
    throw e;
  }
}
