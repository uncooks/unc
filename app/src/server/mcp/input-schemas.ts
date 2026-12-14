import * as z from "zod";

/**
 * OpenCode can serialize a model-supplied JSON null as the string `"null"` for
 * nullable MCP arguments. Normalize that transport artifact before validating
 * the intended nullable value.
 */
export function mcpNullableInput<T extends z.ZodType>(schema: T) {
  return z.preprocess((value) => (value === "null" ? null : value), schema.nullable());
}
