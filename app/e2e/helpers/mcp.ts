import { signMcpJwt, type McpJwtSignPayload } from "@/server/mcp/auth";
import type { JsonObject, JsonValue } from "@/lib/json-value";

/**
 * Kept in sync with `playwright.config.ts`. This is a test-only signing key,
 * not an application credential; the separately-built Next process and the
 * Playwright process must nevertheless use the exact same bytes.
 */
export const E2E_MCP_SESSION_JWT_SECRET = "playwright-e2e-mcp-session-jwt-secret-32chars-min";

interface McpTextContent {
  type: "text";
  text: string;
}

interface McpToolCallResponse {
  result?: { content?: McpTextContent[]; isError?: boolean };
  error?: { code?: number; message?: string };
}

export interface E2eMcpClient {
  readonly token: string;
  callToolText(name: string, args?: JsonObject): Promise<string>;
  callToolJson<T extends JsonValue>(name: string, args?: JsonObject): Promise<T>;
}

/** A todo receipt has exactly one leading #seq, never an incidental number in prose. */
export function todoIdFromText(text: string): number {
  const match = /^#([1-9]\d*)(?:\tqueued)?(?:\n|$)/u.exec(text);
  const id = Number(match?.[1]);
  if (!Number.isSafeInteger(id)) throw new Error(`Invalid MCP todo receipt: ${text}`);
  return id;
}

/** Mint the same HS256 session JWT a spawned runtime receives. */
export function signE2eMcpJwt(claims: McpJwtSignPayload): Promise<string> {
  return signMcpJwt(claims, process.env.MCP_SESSION_JWT_SECRET ?? E2E_MCP_SESSION_JWT_SECRET);
}

/** Document tools a task agent reaches only through the `doc` CLI. */
const DOC_CLIENT_TOOLS: ReadonlySet<string> = new Set([
  "list_documents",
  "list_document_kinds",
  "diff_document",
  "create_document",
  "update_document",
]);

/**
 * Real JSON-RPC-over-HTTP client for the running `/mcp` route. It deliberately
 * does not import or call an MCP handler in-process: authentication, request
 * parsing, tool registration, and response serialization are all exercised by
 * the separately-built E2E server.
 */
export async function createE2eMcpClient(
  origin: string,
  claims: McpJwtSignPayload,
): Promise<E2eMcpClient> {
  const token = await signE2eMcpJwt(claims);
  const endpoint = `${origin.replace(/\/$/, "")}/mcp`;

  async function callToolText(name: string, args: JsonObject = {}): Promise<string> {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "mcp-protocol-version": "2024-11-05",
        ...(name.includes("memory") ||
        (name === "read" && typeof args.ref === "string" && args.ref.startsWith("memory://"))
          ? { "x-unc-client": "mem" }
          : DOC_CLIENT_TOOLS.has(name)
            ? { "x-unc-client": "doc" }
            : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const body = (await response.json()) as McpToolCallResponse;
    if (!response.ok || body.error || body.result?.isError) {
      const message =
        body.error?.message ??
        body.result?.content?.[0]?.text ??
        `MCP tool ${name} failed with HTTP ${String(response.status)}`;
      throw new Error(message);
    }
    const text = body.result?.content?.[0]?.text;
    if (text == null) throw new Error(`MCP tool ${name} returned no text content`);
    return text;
  }

  return {
    token,
    callToolText,
    async callToolJson<T extends JsonValue>(name: string, args: JsonObject = {}) {
      if (!DOC_CLIENT_TOOLS.has(name) && !name.includes("memory")) {
        throw new Error(`MCP tool ${name} returns text; use callToolText`);
      }
      const text = await callToolText(name, args);
      try {
        return JSON.parse(text.replace(/^version: [^\r\n]+\r?\n(?:\r?\n)?/, "")) as T;
      } catch {
        throw new Error(`MCP tool ${name} did not return JSON text`);
      }
    },
  };
}
