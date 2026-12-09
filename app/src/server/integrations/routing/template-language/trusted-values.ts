import type { JsonValue } from "@/lib/json-value";

type Check = (value: JsonValue) => boolean;

const identifier: Check = (value) =>
  typeof value === "string" && /^[a-z][a-z0-9_]{0,31}$/.test(value);
const oneOf =
  (...values: string[]): Check =>
  (value) =>
    typeof value === "string" && values.includes(value);
const fullSha: Check = (value) =>
  typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
const positiveInteger: Check = (value) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const isoTime: Check = (value) => {
  if (typeof value !== "string") return false;
  const time = new Date(value);
  return !Number.isNaN(time.getTime()) && time.toISOString() === value;
};
const uuid: Check = (value) =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

const forge: Record<string, Check> = {
  "payload.action": identifier,
  "payload.state": identifier,
  "payload.reviewState": oneOf(
    "approved",
    "changes_requested",
    "commented",
    "dismissed",
    "pending",
    "unapproved",
  ),
  "payload.outcome": oneOf("passed", "failed", "cancelled"),
  "payload.headSha": fullSha,
  "payload.beforeSha": fullSha,
  "payload.target.number": positiveInteger,
};

/**
 * Provider-produced values whose closed vocabulary or format cannot carry
 * prose. Names, titles, bodies and URLs (whose paths embed user-chosen names)
 * stay external data.
 */
const TRUSTED_VALUES: Record<string, Record<string, Check>> = {
  github: forge,
  gitlab: forge,
  schedule: { "payload.nominalFireAt": isoTime, "payload.scheduleId": uuid },
};

/** Keyed by the server-set envelope provider; a value failing its check stays untrusted. */
export function isTrustedTemplateValue(
  provider: JsonValue | undefined,
  path: string,
  value: JsonValue | undefined,
): boolean {
  if (typeof provider !== "string" || value === undefined) return false;
  const checks = Object.hasOwn(TRUSTED_VALUES, provider) ? TRUSTED_VALUES[provider] : undefined;
  const check = checks && Object.hasOwn(checks, path) ? checks[path] : undefined;
  return check?.(value) ?? false;
}
