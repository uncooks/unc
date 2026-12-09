import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { publicFetch } from "@/server/network/public-fetch";

export const MCP_OAUTH_HTTP_TIMEOUT_MS = 15_000;

/** A body-inclusive deadline for every MCP OAuth HTTP exchange. */
export const mcpOAuthFetch: FetchLike = async (input, init) => {
  try {
    return await publicFetch(input, init, { totalDeadlineMs: MCP_OAUTH_HTTP_TIMEOUT_MS });
  } catch (error) {
    throw new Error("MCP OAuth HTTP request failed", { cause: error });
  }
};
