import type { JsonValue } from "@/lib/json-value";

export const PUBLIC_PAYLOAD_MAX_BYTES = 16_384;
const SECRET_KEY = /secret|token|password|authorization|api[_-]?key|signature|cookie|headers?/i;

/** Display-only projection: never serialize credentials or unbounded provider content. */
export function redactPublicPayload(payload: JsonValue): JsonValue {
  let remaining = 500;
  function project(value: JsonValue, depth: number): JsonValue {
    if (--remaining < 0 || depth > 8) return "[truncated]";
    if (typeof value === "string") return value.slice(0, 1024);
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) {
      const result: JsonValue[] = [];
      for (const item of value) {
        if (remaining <= 0) {
          result.push("[truncated]");
          break;
        }
        result.push(project(item, depth + 1));
      }
      return result;
    }
    const entries: [string, JsonValue][] = [];
    for (const [key, item] of Object.entries(value)) {
      if (remaining <= 0) break;
      const projected = SECRET_KEY.test(key) ? "[redacted]" : project(item, depth + 1);
      remaining--;
      entries.push([key.slice(0, 256), projected]);
    }
    return Object.fromEntries(entries);
  }
  const result = project(payload, 0);
  return new TextEncoder().encode(JSON.stringify(result)).byteLength <= PUBLIC_PAYLOAD_MAX_BYTES
    ? result
    : "[payload omitted: size limit]";
}
