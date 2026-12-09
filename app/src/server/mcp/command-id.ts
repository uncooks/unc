import { isPatHost } from "@/lib/manager-task";
import { createHash } from "node:crypto";
import { trace } from "@opentelemetry/api";
import type { ResolvedMcpSession } from "@/server/mcp/session";

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
declare const DOCUMENT_INVOCATION_ID: unique symbol;

/** Canonical UUID syntax. Trust comes from the verified session accessor below. */
export type DocumentInvocationId = string & { readonly [DOCUMENT_INVOCATION_ID]: true };

/** Parse the reserved runtime call-id shape. Authentication is handled separately. */
export function parseDocumentInvocationCallId(callId: string | null): DocumentInvocationId | null {
  if (!callId?.startsWith("doc:")) return null;
  const invocationId = callId.slice("doc:".length);
  return CANONICAL_UUID.test(invocationId) ? (invocationId as DocumentInvocationId) : null;
}

/**
 * What separates one MCP tool invocation from another.
 *
 * JSON-RPC request ids are scoped to a client connection and restart low every
 * time a client initializes, so `(agent, task, tool, requestId)` alone is NOT an
 * identity: an agent can send `finish_task` with request id 19 from
 * two spawns five hours apart, both hashing to
 * `mcp:finish_task:0e49c0559…`, and the task-state kernel rejected the second
 * (different payload, same command id) with `TaskStateReplayConflictError`.
 *
 * No component is read from the agent row on purpose. The row holds the CURRENT
 * incarnation, so a late request from a superseded one would be labelled with
 * its successor's value, and the column is nullable. Identity travels with the
 * request or the credential instead.
 */
export interface McpInvocationScope {
  /**
   * `x-unc-mcp-call-id`, minted by the runtime MCP proxy for one logical
   * `tools/call`. The proxy is the only party that sees both the request and
   * whether its response was actually delivered, so it can tell a retry of one
   * call (same id, response never finished) from a second call recycling the
   * same JSON-RPC id (previous response delivered). When present it decides
   * identity on its own — the session id and nonce add nothing to a value that
   * is already unique per invocation and stable per retry.
   *
   * Null for callers that do not come through the proxy, such as PAT
   * sessions and external MCP clients.
   */
  runtimeCallId: string | null;
  /**
   * Canonical UUID from a `doc:<uuid>` runtime call id after
   * `authenticateMcpSession` has verified that the request came from a runtime
   * JWT and carried `x-unc-client: doc`.
   *
   * Document mutation handlers consume this field rather than parsing
   * `runtimeCallId` again. Null means the request has no authenticated private
   * document invocation.
   */
  verifiedDocumentInvocationId?: DocumentInvocationId | null;
  /**
   * The `mcp-session-id` the request carried. `handleMcpRequest` mints one only
   * on the response to an `initialize`, so a client adopts its value at the
   * handshake — before it can call a tool — and echoes the same value for the
   * rest of its life, across transport reconnects included. One MCP client is
   * one value; a second connection, a respawned CLI, and a second PAT client
   * each get their own.
   *
   * Null for a client that never handshakes (the `mem` CLI posts a bare
   * `tools/call`) and for every client that initialized before the server
   * started issuing the header. Null is stable too, which is the point: a
   * mid-life switch from null to a minted id would give a call's own retry a
   * different identity than the call.
   */
  mcpSessionId: string | null;
  /**
   * The `nonce` claim of the session JWT — minted per token in `signMcpJwt`,
   * and every token is one spawn's `UNC_MCP_SESSION_TOKEN`. This separates
   * spawns even for a client that ignores session ids, and it is bound to the
   * credential the request authenticated with. Null for PAT sessions (a PAT is
   * a long-lived credential, not a spawn) and for tokens signed before the
   * claim shipped.
   */
  credentialNonce: string | null;
}

/**
 * Authenticated private document invocation id for proposal mutation replay.
 * Consumers must use this value, not parse the untrusted call-id header.
 */
export function verifiedDocumentInvocationId(
  session: Pick<ResolvedMcpSession, "invocationScope">,
): DocumentInvocationId | null {
  return session.invocationScope.verifiedDocumentInvocationId ?? null;
}

/** How much of the scope is actually populated — a span attribute, not logic. */
export function mcpInvocationScopeKind(
  scope: McpInvocationScope,
): "call" | "session" | "credential" | "legacy" {
  if (scope.runtimeCallId !== null) return "call";
  if (scope.mcpSessionId !== null) return "session";
  if (scope.credentialNonce !== null) return "credential";
  return "legacy";
}

/**
 * The digest this file produced before invocation scope existed.
 *
 * A request with NO scope at all is a pre-change client on a pre-change token —
 * the only shape that can have a receipt written by the old code. Its retries
 * have to keep finding that receipt across the deploy, so a scope-less request
 * keeps exactly the old identity, including the manager surface's variant,
 * which omitted `requestIdType`. Nothing is rewritten; new callers never reach
 * this path.
 */
function legacyCommandDigest(
  session: Pick<ResolvedMcpSession, "agentId" | "taskId" | "taskKind"> &
    Partial<Pick<ResolvedMcpSession, "workflowId">>,
  toolName: string,
  requestId: string | number,
): string {
  const payload = isPatHost({ kind: session.taskKind, workflowId: session.workflowId ?? null })
    ? { agentId: session.agentId, taskId: session.taskId, toolName, requestId }
    : {
        agentId: session.agentId,
        taskId: session.taskId,
        toolName,
        requestIdType: typeof requestId,
        requestId,
      };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

/**
 * Durable identity of one MCP tool invocation, used as the task-state kernel's
 * `commandId`.
 *
 * Retrying the same invocation — a lost response, a transport-level replay —
 * hashes to the same id, so the kernel replays its recorded transition. A
 * changed payload under that id still raises the kernel's replay conflict: the
 * payload deliberately does NOT participate here, or that guard would never
 * fire.
 *
 * Residual: an MCP client that is NOT behind the runtime proxy (a PAT client,
 * an external one) has no call id, so within one of its sessions a recycled
 * JSON-RPC id is still one command id. Those sessions reach `cancel_task` and
 * `restore_task` only, and nothing in the protocol distinguishes their retries
 * from their reuse.
 */
export function mcpToolCommandId(
  session: Pick<ResolvedMcpSession, "agentId" | "taskId" | "taskKind" | "invocationScope"> &
    Partial<Pick<ResolvedMcpSession, "workflowId">>,
  toolName: string,
  requestId: string | number,
): string {
  const scope = session.invocationScope;
  if (scope.runtimeCallId?.startsWith("doc:")) {
    const documentInvocationId = parseDocumentInvocationCallId(scope.runtimeCallId);
    if (
      documentInvocationId === null ||
      documentInvocationId !== verifiedDocumentInvocationId(session)
    ) {
      throw new Error("private document invocation identity is not authenticated");
    }
    if (toolName !== "create_document" && toolName !== "update_document") {
      throw new Error(
        "private document invocation identity is valid only for create_document or update_document",
      );
    }
  }
  const scopeKind = mcpInvocationScopeKind(scope);
  const digest =
    scopeKind === "legacy"
      ? legacyCommandDigest(session, toolName, requestId)
      : createHash("sha256")
          .update(
            JSON.stringify({
              agentId: session.agentId,
              taskId: session.taskId,
              toolName,
              // A call id stands alone. Mixing the session id in would undo it:
              // the retry of an undelivered call made through a client that has
              // since re-initialized carries the same call id and a NEW session
              // id, and must still hash to the command it is retrying.
              ...(scope.runtimeCallId !== null
                ? { runtimeCallId: scope.runtimeCallId }
                : {
                    mcpSessionId: scope.mcpSessionId,
                    credentialNonce: scope.credentialNonce,
                    requestIdType: typeof requestId,
                    requestId,
                  }),
            }),
          )
          .digest("hex");
  const commandId = `mcp:${toolName}:${digest}`;
  // Diagnosable from traces alone: the scope that produced the id and the id
  // itself, never anything derived from the tool's arguments.
  trace.getActiveSpan()?.setAttributes({
    "mcp.invocation.scope_kind": scopeKind,
    "mcp.invocation.call_id": scope.runtimeCallId ?? "",
    "mcp.invocation.session_id": scope.mcpSessionId ?? "",
    "mcp.invocation.credential_nonce": scope.credentialNonce ?? "",
    "mcp.invocation.request_id": String(requestId),
    "mcp.command.tool": toolName,
    "mcp.command.id": commandId,
  });
  return commandId;
}
