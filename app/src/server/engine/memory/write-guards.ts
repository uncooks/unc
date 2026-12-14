import { MEMORY_CONFLICT_MARKERS } from "@/server/engine/messages";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { z } from "zod";

export const memoryVersionSchema = z.union([
  z
    .string()
    .max(64)
    .regex(/^(\d+|s[0-9A-Za-z]{1,40}\.\d+)$/),
  z.number().int().positive().transform(String),
]);

/** Conflict delimiters are only meaningful at the beginning of a source line. */
export function hasMemoryConflictMarkers(body: string): boolean {
  return /^(?:<<<<<<< current|>>>>>>> proposed)\r?$/m.test(body);
}

export function assertNoMemoryConflictMarkers(body: string): void {
  if (hasMemoryConflictMarkers(body)) {
    throw new McpToolError(MEMORY_CONFLICT_MARKERS);
  }
}

export function sharedMemoryVersion(version: string | number | undefined): number | undefined {
  if (version === undefined) return undefined;
  const token = memoryVersionSchema.parse(version);
  if (!/^\d+$/.test(token)) throw new McpToolError("Memory changed; re-read it before writing");
  const value = Number(token);
  if (!Number.isSafeInteger(value) || value < 1) throw new McpToolError("Invalid memory version");
  return value;
}
