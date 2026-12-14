import * as z from "zod";
import { McpToolError } from "@/server/engine/delivery";

export const agentFilePathInputSchema = z
  .string()
  .min(1)
  .max(4096)
  .describe("Absolute path to a UTF-8 file under $UNC_AGENT_DIR");

export function hasExactlyOneInput(
  inline: string | readonly string[] | undefined,
  path: string | readonly string[] | undefined,
): boolean {
  return (inline === undefined) !== (path === undefined);
}

export function hasAtMostOneInput(
  inline: string | readonly string[] | undefined,
  path: string | readonly string[] | undefined,
): boolean {
  return inline === undefined || path === undefined;
}

export function rejectUnexpandedPathInput(
  value: string | readonly string[] | undefined,
  field: string,
): void {
  if (value !== undefined) {
    throw new McpToolError(`${field} must be expanded by the runtime before this tool is called`);
  }
}

export function requireInlineInput<T extends string | readonly string[]>(
  inline: T | undefined,
  path: string | readonly string[] | undefined,
  field: string,
): T {
  rejectUnexpandedPathInput(path, field);
  if (inline === undefined) throw new McpToolError(`${field} is required`);
  return inline;
}

export function optionalInlineInput<T extends string | readonly string[]>(
  inline: T | undefined,
  path: string | readonly string[] | undefined,
  field: string,
): T | undefined {
  rejectUnexpandedPathInput(path, field);
  return inline;
}
