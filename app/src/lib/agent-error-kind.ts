/**
 * The closed provider-error vocabulary, shared by the runtime and the control
 * plane.
 *
 * The runtime classifies every adapter failure into exactly one of these ten
 * tokens and sends it as `errorType` on an `AgentStateChanged{newState:
 * "errored"}` frame. Provider prose travels beside it in `errorMessage` and the
 * raw discriminant in `providerCode`, so nothing free-form reaches this
 * vocabulary any more.
 *
 * `errorType` is still typed as a bounded string on the wire rather than a
 * `z.enum` (`server/runtime/protocol.ts`): rejecting an unrecognized value
 * would drop the errored transition. The wire stays permissive and every
 * reader normalizes.
 */

/** The ten error kinds, in no significant order. */
export const AGENT_ERROR_KINDS = [
  "overloaded",
  "rate_limited",
  "quota_exceeded",
  "auth_failure",
  "network",
  "context_exhausted",
  "insufficient_credits",
  "policy_refusal",
  "permission_prompt",
  "unknown",
] as const;
export type AgentErrorKind = (typeof AGENT_ERROR_KINDS)[number];

/**
 * Kinds the runtime raises from its own observation of the CLI, never from a
 * provider failure: `permission_prompt` is the turn-stall watchdog finding a
 * permission prompt no runtime dialog handler answers. No provider error
 * classifies to these, so scripted provider failures cannot produce them.
 */
export const RUNTIME_RAISED_ERROR_KINDS = [
  "permission_prompt",
] as const satisfies readonly AgentErrorKind[];

/**
 * Control-plane recovery fences stored in `agents.error_type`.
 * Display normalization includes these markers alongside provider kinds.
 * Their lifetime ends through their explicit recovery or reset path.
 */
export const AGENT_ERROR_MARKERS = [
  "restart_loop",
  "spawn_failed",
  "code_target_spawn_refused",
  "nudge_loop",
  "execution_repo_invalidated",
  "repo_not_ready",
] as const;
export type AgentErrorMarker = (typeof AGENT_ERROR_MARKERS)[number];

/**
 * Spawn failures that wait for explicit user recovery: a runtime-reported
 * `spawn_failed`, a fenced code-target checkout refusal, or `repo_not_ready`
 * when the project repository has no usable connection at spawn preparation.
 * Manual Start and user messages clear these markers.
 */
export function isSpawnFailureFence(
  errorType: string | null | undefined,
): errorType is "restart_loop" | "spawn_failed" | "repo_not_ready" | "code_target_spawn_refused" {
  return (
    errorType === "restart_loop" ||
    errorType === "spawn_failed" ||
    errorType === "repo_not_ready" ||
    errorType === "code_target_spawn_refused"
  );
}

/** Every token a display surface can be handed. */
export type AgentErrorLabel = AgentErrorKind | AgentErrorMarker;

/**
 * The kinds whose recovery policy can arm `agents.retry_not_before`, and
 * therefore the only values `agents.retry_reason` ever holds.
 *
 * Kept as its own union rather than derived from the policy table so the column
 * type does not silently widen when a policy changes.
 */
export const AGENT_RETRY_REASONS = [
  "overloaded",
  "rate_limited",
  "network",
  "quota_exceeded",
] as const;
export type AgentRetryReason = (typeof AGENT_RETRY_REASONS)[number];

const RETRY_REASON_SET: ReadonlySet<string> = new Set(AGENT_RETRY_REASONS);

/**
 * The kind as a retry reason, or null when the kind can never arm a retry.
 *
 * `AGENT_RETRY_REASONS` is a hand-written subset of `AGENT_ERROR_KINDS`, so
 * TypeScript cannot narrow one to the other on its own. Every caller has
 * already consulted the policy table and knows the answer is non-null; the
 * check is here so the column type stays honest if the two lists drift.
 */
export function asRetryReason(kind: AgentErrorKind): AgentRetryReason | null {
  return RETRY_REASON_SET.has(kind) ? (kind as AgentRetryReason) : null;
}

const KIND_SET: ReadonlySet<string> = new Set(AGENT_ERROR_KINDS);
const LABEL_SET: ReadonlySet<string> = new Set<string>([
  ...AGENT_ERROR_KINDS,
  ...AGENT_ERROR_MARKERS,
]);

/**
 * The provider kind for a raw wire token. Total, never throws.
 *
 * This is the classification input for the recovery policy, which has no
 * opinion about control-plane markers: a `nudge_loop` row is not a provider
 * failure and must not arm a retry. Anything unrecognised — a legacy
 * free-form message, the production `{"additionalDetails":null,…}` blob, an
 * empty string, `null` — becomes `unknown`, whose policy is user action.
 */
export function normalizeErrorKind(raw: string | null | undefined): AgentErrorKind {
  if (typeof raw !== "string") return "unknown";
  return KIND_SET.has(raw) ? (raw as AgentErrorKind) : "unknown";
}

/**
 * The display token for provider kinds and control-plane markers. Total, never throws.
 *
 * Every surface that renders an error to a human uses this one. Running a
 * marker through {@link normalizeErrorKind} instead would collapse it to
 * `unknown`, erasing `nudge_loop`'s "send a message to recover" instruction and
 * making the marker arms of the copy map unreachable.
 */
export function normalizeErrorLabel(raw: string | null | undefined): AgentErrorLabel {
  if (typeof raw !== "string") return "unknown";
  return LABEL_SET.has(raw) ? (raw as AgentErrorLabel) : "unknown";
}

/**
 * Truncate to `max` CODE POINTS, matching the runtime's Rust caps.
 *
 * `String.prototype.slice` counts UTF-16 code units and will cut an astral
 * character in half, leaving a lone surrogate that survives JSON but renders as
 * a replacement character and breaks any later equality check. The runtime
 * caps at 64/400 scalar values. Apply the same width limit at ingestion to
 * enforce the storage contract even if the emitter regresses.
 */
export function truncateByCodePoint(value: string, max: number): string {
  // Code points are exactly the unit wanted here: the runtime counts Unicode
  // scalar values, and matching it is what keeps a truncated message identical
  // on both sides. `Intl.Segmenter` would count grapheme clusters, which is the
  // right unit for a UI and the wrong one for a storage width shared with Rust.
  // oxlint-disable-next-line typescript/no-misused-spread
  const points = [...value];
  return points.length <= max ? value : points.slice(0, max).join("");
}

/** Storage width of `agents.last_error_provider_code`, in code points. */
export const LAST_ERROR_PROVIDER_CODE_MAX = 64;
/** Storage width of `agents.last_error_message`, in code points. */
export const LAST_ERROR_MESSAGE_MAX = 400;
