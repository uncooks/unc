import { createHash } from "node:crypto";
import type { JsonValue } from "@/lib/json-value";
import type { ResultSubmissionRequest } from "./types";

function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key] ?? null)}`)
    .join(",")}}`;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Object keys are stable; caller include and exclude order remains significant.
 * An empty `exclude` hashes the same object as a request without one. The
 * constant `structuredResult: null` member keeps every stored `request_hash`
 * computed with a null structured member replayable; one computed with
 * non-null structured output conflicts on its command id.
 */
export function resultRequestHash(request: ResultSubmissionRequest): string {
  const exclude = request.exclude ?? [];
  return sha256Hex(
    canonicalJson({
      commandId: request.commandId,
      include: [...request.include],
      ...(exclude.length > 0 ? { exclude: [...exclude] } : {}),
      structuredResult: null,
      summary: request.summary,
    }),
  );
}
