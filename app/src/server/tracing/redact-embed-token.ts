/**
 * Keeps the Slack review embed capability out of telemetry, on every span.
 * - The page path `/embed/slack/result/<token>` reaches `http.target`,
 *   `url.path`, `url.full`, `http.url` and some span names. It becomes
 *   `/embed/slack/result/[token]`.
 * - The embed API takes the token as `Authorization: Bearer <token>`. HyperDX's
 *   advanced network capture records request and response headers as
 *   string-array attributes such as `http.request.header.authorization`. Any
 *   Bearer value becomes `Bearer [redacted]`.
 * - Anything else shaped like a capability token (exactly 43 base64url
 *   characters, the encoding of 32 random bytes) becomes `[redacted]`.
 * - GitHub App callbacks (`GITHUB_APP_CALLBACK_PATHS`: manifest callback,
 *   setup and OAuth callbacks): a query string after one of those paths
 *   becomes `?[redacted]`. When any attribute or the span name names a
 *   callback path, the span's `url.query` becomes `[redacted]` too, which
 *   covers the stable HTTP conventions that split path and query. The
 *   outbound `/app-manifests/<code>/conversions` path becomes
 *   `/app-manifests/[code]/conversions`. An unspent manifest code exchanges
 *   for the App private key for an hour.
 * - Webhook ingress (`/api/hooks/...`) drops captured request/response bodies
 *   and body-derived attributes, independently of status or SDK capture settings.
 * - Outgoing-webhook settings and channel-post calls drop bodies (including
 *   mixed batches); outgoing webhook transport also drops captured headers.
 * The processor runs first and applies this when a span starts and again when
 * it ends, to string and string-array attributes and the span name.
 */
import type { JsonValue } from "@/lib/json-value";
import type { AttributeValue, Context } from "@opentelemetry/api";
import type { ReadableSpan, Span, SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { GITHUB_APP_CALLBACK_PATHS } from "@/server/git/github-app/paths";
import { globalSdkTracerProvider, prependSpanProcessor } from "./span-processor-list";

export const REDACTED_EMBED_PATH = "/embed/slack/result/[token]";
export const REDACTED_BEARER = "Bearer [redacted]";
export const REDACTED_TOKEN = "[redacted]";

/**
 * The embed path at the start of a value: a bare path, a path after an
 * absolute URL's origin, or a path after uppercase words such as `GET ` in a
 * span name. `/api/embed/slack/result/...` does not match.
 */
const EMBED_PATH_AT_START =
  /^((?:[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/\s]+)|(?:[A-Z]+ )*)\/embed\/slack\/result\/[^/?#\s]+/;
const BEARER_VALUE = /\bBearer\s+[^\s,;"']+/gi;
/** A run of exactly 43 base64url characters: `randomBytes(32).toString("base64url")`. */
const TOKEN_SHAPED = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g;

const KNOWN_CALLBACK_PATHS = GITHUB_APP_CALLBACK_PATHS.map((path) =>
  path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
).join("|");
/** Each provider id occupies one callback path segment, including colon-encoded instance ids. */
const CALLBACK_PATHS = `${KNOWN_CALLBACK_PATHS}|/api/auth/(?:oauth2/)?callback/[^/?#\\s]+`;
const CALLBACK_PATH = new RegExp(`(?:${CALLBACK_PATHS})\\/?(?![\\w/-])`);
const CALLBACK_QUERY = new RegExp(`((?:${CALLBACK_PATHS})\\/?)\\?[^\\s#]*`, "g");
const MANIFEST_CONVERSION_PATH = /\/app-manifests\/[^/?#\s]+\/conversions/g;
export const REDACTED_CALLBACK_QUERY = "?[redacted]";
const WEBHOOK_PATH = /\/api\/hooks(?:\/|$|[?#\s])/;
const OUTGOING_WEBHOOK_PATH = /\/api\/trpc\/[^?#\s]*outgoingWebhooks(?:\.|%2e)/i;
// HTTP spans share the MCP endpoint; select sensitive calls from the captured JSON-RPC body.
const MCP_PATH = /\/mcp(?:\/|$|[?#\s])/;
const CHANNEL_POST_TOOL = /(?:^|\.)post_to_channel$/;
const AUTH_PATH = /\/api\/auth(?:\/|$|[?#\s])/;
const OAUTH_TOKEN_PATH = /\/(?:login\/oauth\/access_token|oauth\/token)(?:[/?#\s]|$)/;
const AUTH_COOKIE = /(?:__Secure-)?better-auth\./i;
const sensitiveKey = (key: string) =>
  key
    .split("")
    .map((character) => `(?:${character}|%${character.charCodeAt(0).toString(16)})`)
    .join("");
const OAUTH_QUERY_SECRET = new RegExp(
  `((?:^|[?&\\s]|%3f|%26)(?:${["state", "code", "code_verifier"].map(sensitiveKey).join("|")})(?:=|%3d))(?:(?!%26|%23)[^&#\\s"'<>])*`,
  "gi",
);

/** OAuth query values can occur in authorize Location headers and error messages. */
export function redactOAuthQuerySecrets(value: string): string {
  return value.replace(OAUTH_QUERY_SECRET, `$1${REDACTED_TOKEN}`);
}

/** Stable HTTP semconv (`OTEL_SEMCONV_STABILITY_OPT_IN=http` or `http/dup`) query attribute. */
const URL_QUERY_ATTRIBUTE = "url.query";
export const REDACTED_MANIFEST_CONVERSION_PATH = "/app-manifests/[code]/conversions";

/** Rewrite the embed page path at the start of a URL, path or span name. */
export function redactEmbedToken(value: string): string {
  return value.replace(EMBED_PATH_AT_START, `$1${REDACTED_EMBED_PATH}`);
}

const BEARER_WORD = /bearer/i;

/**
 * Every rule above, on one string. Each rewrite runs only when a literal its
 * pattern needs is present in the current value; the token shape has none.
 */
export function redactTelemetryString(value: string): string {
  let next = value;
  if (next.includes("/embed/slack/result/")) next = redactEmbedToken(next);
  if (next.includes("=") || next.includes("%3d") || next.includes("%3D"))
    next = redactOAuthQuerySecrets(next);
  if (next.includes("?")) next = next.replace(CALLBACK_QUERY, `$1${REDACTED_CALLBACK_QUERY}`);
  if (next.includes("/app-manifests/"))
    next = next.replace(MANIFEST_CONVERSION_PATH, REDACTED_MANIFEST_CONVERSION_PATH);
  if (BEARER_WORD.test(next)) next = next.replace(BEARER_VALUE, REDACTED_BEARER);
  return next.replace(TOKEN_SHAPED, REDACTED_TOKEN);
}

function redactAttributeValue(value: AttributeValue | undefined): AttributeValue | null {
  if (typeof value === "string") {
    const redacted = redactTelemetryString(value);
    return redacted === value ? null : redacted;
  }
  if (!Array.isArray(value)) return null;
  const redacted: (string | null | undefined)[] = [];
  let changed = false;
  for (const element of value) {
    // Number and boolean arrays carry no token.
    if (typeof element === "number" || typeof element === "boolean") return null;
    const next = typeof element === "string" ? redactTelemetryString(element) : element;
    if (next !== element) changed = true;
    redacted.push(next);
  }
  return changed ? redacted : null;
}

interface SpanFlags {
  /** Names a forge callback route. */
  callback: boolean;
  auth: boolean;
  webhook: boolean;
  mcpHttp: boolean;
  /** An outgoing-webhook settings path, or the channel-post tool. */
  sensitivePath: boolean;
  tokenExchange: boolean;
}

/** Every path flag over the span name and string attributes, in one pass over the attributes. */
function spanFlags(span: Span): SpanFlags {
  const flags: SpanFlags = {
    callback: CALLBACK_PATH.test(span.name),
    auth: AUTH_PATH.test(span.name),
    webhook: WEBHOOK_PATH.test(span.name),
    mcpHttp: MCP_PATH.test(span.name),
    sensitivePath: OUTGOING_WEBHOOK_PATH.test(span.name) || CHANNEL_POST_TOOL.test(span.name),
    tokenExchange: OAUTH_TOKEN_PATH.test(span.name),
  };
  for (const value of Object.values(span.attributes)) {
    if (typeof value !== "string") continue;
    flags.callback ||= CALLBACK_PATH.test(value);
    flags.auth ||= AUTH_PATH.test(value);
    flags.webhook ||= WEBHOOK_PATH.test(value);
    flags.mcpHttp ||= MCP_PATH.test(value);
    flags.sensitivePath ||= OUTGOING_WEBHOOK_PATH.test(value) || value === "post_to_channel";
    flags.tokenExchange ||= OAUTH_TOKEN_PATH.test(value);
  }
  return flags;
}

function isChannelPostBody(value: AttributeValue | undefined): boolean {
  if (typeof value !== "string" || value.length > 64 * 1024) return true;
  try {
    const parsed = JSON.parse(value) as JsonValue;
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    return messages.some((message: JsonValue) => {
      if (!message || typeof message !== "object" || !("method" in message)) return true;
      if (message.method !== "tools/call") return false;
      if (
        !("params" in message) ||
        !message.params ||
        typeof message.params !== "object" ||
        !("name" in message.params)
      )
        return true;
      return message.params.name === "post_to_channel";
    });
  } catch {
    return true;
  }
}

/**
 * Per started span, each string attribute's value after the last pass. Only
 * the context-free string rewrite is skipped on a match; every flag and the
 * delete and `url.query` rules are evaluated on each pass.
 */
const rewrittenStrings = new WeakMap<Span, Map<string, string>>();

function redactSpan(span: Span, memo?: Map<string, string>): void {
  // Decided before rewriting: the rewrite keeps the path but drops the query.
  const { callback, auth, webhook, mcpHttp, sensitivePath, tokenExchange } = spanFlags(span);
  const outgoingTransport =
    span.name === "outgoing_webhook.send" || span.attributes["unc.outgoing_webhook"] === true;
  const sensitiveBody =
    webhook ||
    outgoingTransport ||
    sensitivePath ||
    (mcpHttp &&
      isChannelPostBody(
        Object.entries(span.attributes).find(
          ([key]) => key.toLowerCase().replace(/[^a-z]/g, "") === "httprequestbody",
        )?.[1],
      ));
  const redactedName = redactTelemetryString(span.name);
  if (redactedName !== span.name) span.updateName(redactedName);
  for (const [key, value] of Object.entries(span.attributes)) {
    const normalized = key.toLowerCase().replace(/[^a-z]/g, "");
    const cookie =
      normalized.endsWith("headercookie") ||
      normalized.endsWith("headerscookie") ||
      normalized.endsWith("headersetcookie") ||
      normalized.endsWith("headerssetcookie");
    const body = normalized.includes("responsebody") || normalized.includes("requestbody");
    const hasAuthCookie =
      typeof value === "string"
        ? AUTH_COOKIE.test(value)
        : Array.isArray(value) &&
          value.some((item) => typeof item === "string" && AUTH_COOKIE.test(item));
    if (
      (auth && (cookie || body)) ||
      ((tokenExchange || sensitiveBody) && body) ||
      (outgoingTransport && normalized.includes("header")) ||
      hasAuthCookie
    ) {
      Reflect.deleteProperty(span.attributes, key);
      continue;
    }
    if (callback && key === URL_QUERY_ATTRIBUTE) {
      if (value !== REDACTED_TOKEN) span.setAttribute(key, REDACTED_TOKEN);
      continue;
    }
    if (typeof value === "string") {
      // Redaction is idempotent: the value this span's last pass wrote or kept needs no rewrite.
      if (memo?.get(key) === value) continue;
      const redacted = redactTelemetryString(value);
      if (redacted !== value) span.setAttribute(key, redacted);
      memo?.set(key, redacted);
      continue;
    }
    const redacted = redactAttributeValue(value);
    if (redacted !== null) span.setAttribute(key, redacted);
  }
  if (span.status.message) {
    const message = redactTelemetryString(span.status.message);
    if (message !== span.status.message) span.setStatus({ ...span.status, message });
  }
  for (const event of span.events) {
    for (const [key, value] of Object.entries(event.attributes ?? {})) {
      const normalized = key.toLowerCase().replace(/[^a-z]/g, "");
      if (
        event.attributes &&
        (sensitiveBody || auth || tokenExchange) &&
        (normalized.includes("responsebody") ||
          normalized.includes("requestbody") ||
          (outgoingTransport && normalized.includes("header")))
      ) {
        Reflect.deleteProperty(event.attributes, key);
        continue;
      }
      const redacted = redactAttributeValue(value);
      if (redacted !== null && event.attributes) event.attributes[key] = redacted;
    }
  }
}

export class EmbedTokenRedactingSpanProcessor implements SpanProcessor {
  onStart(span: Span, _parentContext: Context): void {
    const memo = new Map<string, string>();
    rewrittenStrings.set(span, memo);
    redactSpan(span, memo);
  }

  onEnding(span: Span): void {
    redactSpan(span, rewrittenStrings.get(span));
    rewrittenStrings.delete(span);
  }

  onEnd(_span: ReadableSpan): void {
    // Spans are read-only here; the rewrite happened in onEnding.
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

/**
 * Put the redacting processor first in an already-built tracer provider (the
 * HyperDX path). Throws when the provider has no processor list.
 */
export function installEmbedTokenRedaction(provider: object): void {
  prependSpanProcessor(provider, new EmbedTokenRedactingSpanProcessor());
}

/** Install into the SDK provider behind the global OTel API proxy. */
export function installEmbedTokenRedactionOnGlobalProvider(): void {
  installEmbedTokenRedaction(globalSdkTracerProvider());
}
