import { z } from "zod";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import {
  devServerStartFailureMessage,
  devServerStartTimeoutMessage,
  runtimeCommandAckLostMessage,
  runtimeSessionSupersededMessage,
} from "@/server/engine/messages/runtime-tools";
import { CommandAckRejectedError } from "@/server/runtime/commands";
import { isCommandAckLostError, CommandNotDispatchedError } from "@/server/runtime/command-errors";
import {
  DevServerStartFailedError,
  DevServerStartTimeoutError,
} from "@/server/runtime/dev-server-waiter";
import { SessionSupersededError } from "@/server/runtime/session-authority";

/** Recognized command failures may cross masking wrappers without unwrapping arbitrary causes. */
export function isTypedRuntimeCommandError(error: Error): boolean {
  return (
    error instanceof CommandAckRejectedError ||
    error instanceof CommandNotDispatchedError ||
    isCommandAckLostError(error) ||
    error instanceof SessionSupersededError
  );
}

/** Retain ERROR classification and causes while explicitly authorizing operational public copy. */
export function normalizeMcpToolError(error: Error): Error {
  let message: string;
  // Lost ACKs inherit from SessionSupersededError, but have ambiguous execution.
  if (isCommandAckLostError(error)) message = runtimeCommandAckLostMessage();
  else if (error instanceof CommandAckRejectedError || error instanceof CommandNotDispatchedError)
    message = error.message;
  else if (error instanceof SessionSupersededError) message = runtimeSessionSupersededMessage();
  else if (error instanceof DevServerStartFailedError)
    message = devServerStartFailureMessage(error.message);
  else if (error instanceof DevServerStartTimeoutError) message = devServerStartTimeoutMessage();
  else return error;
  return new McpToolError(message, { failure: true, cause: error, safePublicMessage: message });
}

/** Only the explicit marker authorizes durable replay of public runtime copy. */
export const typedRuntimeFailureSchema = z.object({ message: z.string().min(1) }).strict();
