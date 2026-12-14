import type { JsonValue } from "@/lib/json-value";
import { resolvePath, type TemplateEnvironment } from "./paths";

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

/**
 * A forge CI failure summary that CI settlement composed as final markdown
 * (`payload.failureSummaryFormat: "markdown"`): the formatter escaped every
 * provider string outside its code blocks, so markdown mode inserts it without
 * escaping it again. Still untrusted: agents receive it as external data.
 * `event.text` qualifies only while it is that summary. A summary without the
 * discriminator (admitted before it existed, or a cancelled run's) is escaped
 * like any other value.
 */
export function isComposedMarkdownValue(
  provider: JsonValue | undefined,
  path: string,
  value: JsonValue | undefined,
  env: TemplateEnvironment,
): boolean {
  if (provider !== "github" && provider !== "gitlab") return false;
  if (path !== "payload.failureSummary" && path !== "event.text") return false;
  const kind = resolvePath("payload.kind", env);
  const format = resolvePath("payload.failureSummaryFormat", env);
  const summary = resolvePath("payload.failureSummary", env);
  return kind === "ci" && format === "markdown" && typeof summary === "string" && value === summary;
}
