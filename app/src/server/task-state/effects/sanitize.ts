import { describeLockContention } from "@/server/db/error";
import { isLockContention } from "./lock-contention";
import { reportPublicFailure } from "@/server/public-error";
const EFFECT_DIAGNOSTIC_MAX_LENGTH = 2_048;
const EFFECT_AMBIGUITY_MAX_LENGTH = 4_096;
const EFFECT_AMBIGUITY_CONTEXT_MAX_DEPTH = 12;
const EFFECT_AMBIGUITY_CONTEXT_MAX_VALUES = 256;
const CIRCULAR_CONTEXT_VALUE = "[CIRCULAR]";
const TRUNCATED_CONTEXT_VALUE = "[TRUNCATED]";

const STACK_FRAME_LINE =
  /^\s*(?:at\s+|\.{3}\s+\d+\s+lines?\s+matching\s+cause\s+stack trace|Caused by:\s*)/i;
const SECRET_KEY =
  "(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|signing[_-]?secret|bot[_-]?token|password|passwd|secret|token|authorization)";
const QUOTED_SECRET_ASSIGNMENT_PREFIX = new RegExp(
  `((?:\\\\*["'])?\\b${SECRET_KEY}\\b(?:\\\\*["'])?\\s*[:=]\\s*)`,
  "gi",
);
const AUTHORIZATION_VALUE =
  /((?:\\*["'])?\bauthorization\b(?:\\*["'])?\s*[:=]\s*)(?!\[REDACTED\])(?:bearer|basic|token)?\s*[^\s,;"'}\]]+/gi;
const BEARER_TOKEN = /\bbearer\s+[a-z0-9._~+/=-]{8,}/gi;
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi;
const SECRET_ASSIGNMENT =
  /((?:\\*["'])?\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|signing[_-]?secret|bot[_-]?token|password|passwd|secret|token)\b(?:\\*["'])?\s*[:=]\s*)(?!\[REDACTED\])[^\s,;"'}\]]+/gi;
const SECRET_CONTEXT_KEY =
  /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|signing[_-]?secret|bot[_-]?token|password|passwd|secret|token|authorization)$/i;
const REPOSITORY_TOKEN =
  /\b(?:xox[baprs]-[a-z0-9-]{10,}|gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|(?:sk|rk|pk)_(?:live|test)_[a-z0-9]{12,})\b/gi;
const JWT_TOKEN = /\beyJ[a-z0-9_-]{5,}\.[a-z0-9_-]{5,}\.[a-z0-9_-]{5,}\b/gi;
const SIGNED_QUERY_VALUE =
  /([?&](?:x-amz-(?:signature|credential|security-token)|x-goog-(?:signature|credential)|sig|signature|access_token|refresh_token|token|api[_-]?key)=)[^&#\s]*/gi;

function stripStackTrace(value: string): string {
  return value
    .split(/\r?\n/)
    .filter((line) => !STACK_FRAME_LINE.test(line))
    .join("\n")
    .trim();
}

function quotedValueEnd(value: string, start: number): number | undefined {
  let openingSlashCount = 0;
  while (value[start + openingSlashCount] === "\\") openingSlashCount += 1;

  const delimiter = value[start + openingSlashCount];
  if (delimiter !== '"' && delimiter !== "'") return undefined;

  const escapePeriod = 2 * (openingSlashCount + 1);
  for (let index = start + openingSlashCount + 1; index < value.length; index += 1) {
    if (value[index] !== delimiter) continue;

    let precedingSlashes = 0;
    for (let slashIndex = index - 1; value[slashIndex] === "\\"; slashIndex -= 1) {
      precedingSlashes += 1;
    }
    if (precedingSlashes % escapePeriod === openingSlashCount) return index + 1;
  }

  return value.length;
}

function redactQuotedSecretAssignments(value: string): string {
  let sanitized = "";
  let cursor = 0;
  QUOTED_SECRET_ASSIGNMENT_PREFIX.lastIndex = 0;

  let match = QUOTED_SECRET_ASSIGNMENT_PREFIX.exec(value);
  while (match !== null) {
    const matchIndex = match.index;
    const prefix = match[0];
    const valueStart = matchIndex + prefix.length;
    const valueEnd = quotedValueEnd(value, valueStart);
    if (valueEnd === undefined) {
      match = QUOTED_SECRET_ASSIGNMENT_PREFIX.exec(value);
      continue;
    }

    sanitized += `${value.slice(cursor, matchIndex)}${prefix}[REDACTED]`;
    cursor = valueEnd;
    QUOTED_SECRET_ASSIGNMENT_PREFIX.lastIndex = valueEnd;
    match = QUOTED_SECRET_ASSIGNMENT_PREFIX.exec(value);
  }

  return cursor === 0 ? value : sanitized + value.slice(cursor);
}

function redactSecretShapes(value: string): string {
  return redactQuotedSecretAssignments(value)
    .replace(AUTHORIZATION_VALUE, "$1[REDACTED]")
    .replace(BEARER_TOKEN, "Bearer [REDACTED]")
    .replace(URL_CREDENTIALS, "$1[REDACTED]@")
    .replace(SIGNED_QUERY_VALUE, "$1[REDACTED]")
    .replace(SECRET_ASSIGNMENT, "$1[REDACTED]")
    .replace(REPOSITORY_TOKEN, "[REDACTED]")
    .replace(JWT_TOKEN, "[REDACTED]");
}

export type EffectDiagnostic = Error | string | number | boolean | bigint | null | undefined;

function describeDiagnostic(value: EffectDiagnostic): string {
  if (value instanceof Error) {
    return value.message === "" ? value.name : `${value.name}: ${value.message}`;
  }
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (value === null) return "null";
  return "undefined";
}

/** Mask exceptions; bound already-public reasons and redact known credential shapes. */
export function sanitizeEffectDiagnostic(
  value: EffectDiagnostic,
  options: { expectedContention?: boolean } = {},
): string {
  if (options.expectedContention && value instanceof Error && isLockContention(value))
    return describeLockContention(value, "effect").slice(0, EFFECT_DIAGNOSTIC_MAX_LENGTH);
  if (value instanceof Error) return reportPublicFailure(value, "effect");
  const sanitized = redactSecretShapes(stripStackTrace(describeDiagnostic(value)));
  const useful = sanitized === "" ? "unspecified effect failure" : sanitized;
  return useful.slice(0, EFFECT_DIAGNOSTIC_MAX_LENGTH);
}

export type EffectAmbiguityContextValue =
  | string
  | number
  | boolean
  | null
  | readonly EffectAmbiguityContextValue[]
  | EffectAmbiguityContextObject;

export interface EffectAmbiguityContextObject {
  readonly [key: string]: EffectAmbiguityContextValue;
}

export interface EffectAmbiguityDetailInput {
  kind: string;
  summary: EffectDiagnostic;
  context?: EffectAmbiguityContextObject;
}

export interface PersistedEffectAmbiguityDetail {
  version: 1;
  kind: string;
  summary: string;
  context?: EffectAmbiguityContextObject;
}

function sanitizeKind(kind: string): string {
  const normalized = kind
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "_");
  return normalized === "" ? "unknown_effect_failure" : normalized.slice(0, 80);
}

function sanitizeContextKey(key: string): string {
  const normalized = key.trim().replace(/[^a-zA-Z0-9_.-]+/g, "_");
  return normalized === "" ? "unknownField" : normalized.slice(0, 80);
}

interface ContextSanitizationState {
  remainingValues: number;
  seen: WeakSet<object>;
}

function isContextArray(
  value: readonly EffectAmbiguityContextValue[] | EffectAmbiguityContextObject,
): value is readonly EffectAmbiguityContextValue[] {
  return Array.isArray(value);
}

function sanitizeContextValue(
  value: EffectAmbiguityContextValue | undefined,
  state: ContextSanitizationState,
  depth: number,
): EffectAmbiguityContextValue {
  if (state.remainingValues === 0) return TRUNCATED_CONTEXT_VALUE;
  state.remainingValues -= 1;

  if (typeof value === "string") return sanitizeEffectDiagnostic(value);
  if (value === undefined) return sanitizeEffectDiagnostic(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (depth >= EFFECT_AMBIGUITY_CONTEXT_MAX_DEPTH) return TRUNCATED_CONTEXT_VALUE;
  if (state.seen.has(value)) return CIRCULAR_CONTEXT_VALUE;
  state.seen.add(value);

  if (isContextArray(value)) {
    const sanitized: EffectAmbiguityContextValue[] = [];
    for (const item of value) {
      if (state.remainingValues === 0) {
        sanitized.push(TRUNCATED_CONTEXT_VALUE);
        break;
      }
      sanitized.push(sanitizeContextValue(item, state, depth + 1));
    }
    return sanitized;
  }

  const entries: (readonly [string, EffectAmbiguityContextValue])[] = [];
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (state.remainingValues === 0) {
      entries.push(["truncated", TRUNCATED_CONTEXT_VALUE]);
      break;
    }
    const candidate = SECRET_CONTEXT_KEY.test(key.trim()) ? "[REDACTED]" : value[key];
    entries.push([sanitizeContextKey(key), sanitizeContextValue(candidate, state, depth + 1)]);
  }
  return Object.fromEntries(entries);
}

function boundedContext(
  base: Omit<PersistedEffectAmbiguityDetail, "context">,
  context: EffectAmbiguityContextObject | undefined,
): EffectAmbiguityContextObject | undefined {
  if (context === undefined) return undefined;
  const state: ContextSanitizationState = {
    remainingValues: EFFECT_AMBIGUITY_CONTEXT_MAX_VALUES,
    seen: new WeakSet([context]),
  };
  const entries: (readonly [string, EffectAmbiguityContextValue])[] = [];
  for (const key in context) {
    if (!Object.hasOwn(context, key)) continue;
    if (state.remainingValues === 0) break;
    const candidate: readonly [string, EffectAmbiguityContextValue] = [
      sanitizeContextKey(key),
      sanitizeContextValue(
        SECRET_CONTEXT_KEY.test(key.trim()) ? "[REDACTED]" : context[key],
        state,
        0,
      ),
    ];
    const next = Object.fromEntries([...entries, candidate]);
    if (JSON.stringify({ ...base, context: next }).length > EFFECT_AMBIGUITY_MAX_LENGTH) break;
    entries.push(candidate);
  }
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

/** Converts caller diagnostics into the only ambiguity shape persisted by effects. */
export function buildEffectAmbiguityDetail(
  input: EffectAmbiguityDetailInput,
): PersistedEffectAmbiguityDetail {
  const base: Omit<PersistedEffectAmbiguityDetail, "context"> = {
    version: 1,
    kind: sanitizeKind(input.kind),
    summary: sanitizeEffectDiagnostic(input.summary),
  };
  const context = boundedContext(base, input.context);
  return {
    ...base,
    ...(context === undefined ? {} : { context }),
  };
}
