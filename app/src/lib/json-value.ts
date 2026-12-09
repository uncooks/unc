import { z } from "zod";

export type JsonPrimitive = string | number | boolean | null;

export interface JsonObject {
  [key: string]: JsonValue;
}

export type JsonValue = JsonPrimitive | JsonValue[] | JsonObject;

export function isJsonObject(v: JsonValue): v is JsonObject {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Read a string field off an untrusted JSON object, or null when it is anything else. */
export function jsonStringField(obj: JsonObject, key: string): string | null {
  return typeof obj[key] === "string" ? obj[key] : null;
}

/**
 * Zod counterpart of {@link JsonValue}, for the few wire payloads that carry a
 * provider blob through verbatim (Slack's `files` array on a `file_share`
 * message — W8b stores it untouched so W8c can consume every field).
 *
 * It exists so a `.strict()` wire variant can admit such a field without
 * `z.any()`/`z.unknown()`, both of which would either trip the repo's
 * no-`unknown` rule or hand the UI an unvalidated value.
 */
export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);
