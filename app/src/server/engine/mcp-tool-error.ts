import type { UncoverToolMetadata } from "@/lib/uncover-types";
import { INTERNAL_SERVER_ERROR_MESSAGE } from "./messages/sentinels";
export interface McpToolErrorOptions extends ErrorOptions {
  readonly uncover?: UncoverToolMetadata;
  /** Refusal text for the caller only; keep diagnostics in the message. */
  readonly agentText?: string;
  /** Explicit public copy for a recognized operational failure; never inferred from its cause. */
  readonly safePublicMessage?: string;
  /**
   * `true` when the error wraps an unexpected failure (database, network, an
   * arbitrary caught error) rather than refusing the agent's request. Decides
   * whether `runTool` logs it at ERROR; `cause` is diagnostic only.
   */
  readonly failure?: boolean;
}

/** Brand shared by every `McpToolError` copy, including a second Next bundle's. */
const MCP_TOOL_ERROR_BRAND = Symbol.for("unc.McpToolError");

export class McpToolError extends Error {
  readonly uncover: UncoverToolMetadata | undefined;
  readonly failure: boolean;
  readonly agentText: string | undefined;
  readonly safePublicMessage: string | undefined;
  readonly [MCP_TOOL_ERROR_BRAND] = true;
  constructor(message: string, options?: McpToolErrorOptions) {
    super(
      options?.failure ? (options.safePublicMessage ?? INTERNAL_SERVER_ERROR_MESSAGE) : message,
      options?.failure ? { cause: options.cause ?? new Error(message) } : options,
    );
    this.name = "McpToolError";
    this.uncover = options?.uncover;
    this.failure = options?.failure ?? false;
    this.agentText = this.failure ? undefined : options?.agentText;
    this.safePublicMessage = options?.safePublicMessage;
  }
}

/**
 * `McpToolError` (or a subclass) by instance or by brand: a constructor loaded
 * through another Next server bundle fails `instanceof`.
 */
export function isMcpToolError(error: Error): error is McpToolError {
  return (
    error instanceof McpToolError ||
    (error as Error & { [MCP_TOOL_ERROR_BRAND]?: boolean })[MCP_TOOL_ERROR_BRAND] === true
  );
}
