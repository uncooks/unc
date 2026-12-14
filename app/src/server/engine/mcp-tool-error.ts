import type { UncoverToolMetadata } from "@/lib/uncover-types";
import { formatArtifactUploadFailure } from "./messages/slack";
import { INTERNAL_SERVER_ERROR_MESSAGE } from "./messages/sentinels";
/** Public recovery fields are separate from diagnostic exception text. */
export interface McpFailureRecovery {
  readonly kind: "slack_upload";
  readonly uploadIntentId: string;
}

export function mcpFailureMessage(recovery: McpFailureRecovery | undefined): string {
  if (
    recovery?.kind === "slack_upload" &&
    /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i.test(recovery.uploadIntentId)
  )
    return formatArtifactUploadFailure(recovery.uploadIntentId);
  return INTERNAL_SERVER_ERROR_MESSAGE;
}

export interface McpToolErrorOptions extends ErrorOptions {
  readonly uncover?: UncoverToolMetadata;
  readonly recovery?: McpFailureRecovery;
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
  readonly recovery: McpFailureRecovery | undefined;
  readonly agentText: string | undefined;
  readonly safePublicMessage: string | undefined;
  readonly [MCP_TOOL_ERROR_BRAND] = true;
  constructor(message: string, options?: McpToolErrorOptions) {
    super(
      options?.failure
        ? (options.safePublicMessage ?? mcpFailureMessage(options.recovery))
        : message,
      options?.failure ? { cause: options.cause ?? new Error(message) } : options,
    );
    this.name = "McpToolError";
    this.uncover = options?.uncover;
    this.failure = options?.failure ?? false;
    this.recovery = options?.recovery;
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
