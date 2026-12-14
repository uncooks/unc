import type { ErrorInput } from "@/server/logging/otel-errors";
import { redactOAuthQuerySecrets } from "@/server/tracing/redact-embed-token";

type LogValue = ErrorInput | readonly LogValue[] | { readonly [key: string]: LogValue };
const SENSITIVE_OAUTH_KEY = /^(?:state|code|code_?verifier)$/i;

function sanitize(value: LogValue, seen: WeakSet<object>, depth: number): LogValue {
  if (typeof value === "string") return redactOAuthQuerySecrets(value);
  if (value === null || typeof value !== "object") return value;
  if (depth > 16 || seen.has(value)) return "[omitted]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item: LogValue) => sanitize(item, seen, depth + 1));
  const fields: Record<string, LogValue> = {};
  for (const [key, item] of Object.entries(value) as [string, LogValue][]) {
    if (!SENSITIVE_OAUTH_KEY.test(key) && !(value instanceof Error && key === "cause")) {
      fields[key] = sanitize(item, seen, depth + 1);
    }
  }
  if (value instanceof Error) {
    const error = new Error(redactOAuthQuerySecrets(value.message));
    error.name = redactOAuthQuerySecrets(value.name);
    error.stack = value.stack ? redactOAuthQuerySecrets(value.stack) : undefined;
    Object.assign(error, fields);
    const cause = (value as Error & { cause?: LogValue }).cause;
    if (cause !== undefined) error.cause = sanitize(cause, seen, depth + 1);
    return error;
  }
  return fields;
}

/** StateError carries OAuth credentials in nested details; neither logs nor stdout keep them. */
export function sanitizeBetterAuthLogInput(input: string): string;
export function sanitizeBetterAuthLogInput(input: ErrorInput): ErrorInput;
export function sanitizeBetterAuthLogInput(input: ErrorInput): ErrorInput {
  const value = sanitize(input, new WeakSet(), 0);
  if (value === null || value === undefined || value instanceof Error || typeof value !== "object")
    return value;
  return JSON.stringify(value);
}
