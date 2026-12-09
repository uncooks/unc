import { isIP } from "node:net";

/** URL and header validation shared by outgoing webhook destinations. */

/** Result of a webhook-URL check: `ok` or a human-readable `reason`. */
export type WebhookUrlCheck = { ok: true } | { ok: false; reason: string };

/** False for malformed URLs and URLs carrying username/password userinfo. */
export function isWebhookUrlCredentialFree(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

/** Lowercased IPv4 literal → true when it falls in a private/loopback/link-local/reserved range. */
function isPrivateIPv4(host: string): boolean {
  const parts = host.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === undefined || b === undefined) return false;
  if (a === 0) return true; // 0.0.0.0/8 "this host"
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local (incl. 169.254.169.254 metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  return false;
}

/**
 * Extract the embedded IPv4 dotted-quad from an IPv4-mapped IPv6 address, in
 * EITHER textual form:
 *   - dotted-quad tail  `::ffff:169.254.169.254`
 *   - hex-group tail    `::ffff:a9fe:a9fe`  (what `new URL(...)` canonicalizes to)
 * Returns null when `h` is not a `::ffff:`-mapped address.
 */
function embeddedMappedV4(h: string): string | null {
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(h);
  if (dotted?.[1]) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (hex?.[1] && hex[2]) {
    const g1 = parseInt(hex[1], 16);
    const g2 = parseInt(hex[2], 16);
    return [(g1 >> 8) & 0xff, g1 & 0xff, (g2 >> 8) & 0xff, g2 & 0xff].map(String).join(".");
  }
  return null;
}

/** Normalized IPv6 literal → true when loopback / ULA / link-local / unspecified / v4-mapped-private. */
function isPrivateIPv6(host: string): boolean {
  const h = host.toLowerCase();
  if (h === "::1" || h === "::") return true; // loopback / unspecified
  if (h.startsWith("fe8") || h.startsWith("fe9") || h.startsWith("fea") || h.startsWith("feb")) {
    return true; // fe80::/10 link-local
  }
  if (h.startsWith("fc") || h.startsWith("fd")) return true; // fc00::/7 unique-local
  // IPv4-mapped — route the embedded v4 through the v4 classifier. `new URL(...)`
  // canonicalizes `::ffff:169.254.169.254` to `::ffff:a9fe:a9fe`, so we must
  // decode the hex-group form too (the dotted-quad form alone was dead code).
  // Belt-and-suspenders: treat ANY `::ffff:`-prefixed literal as mapped —
  // reject it outright when its embedded v4 can't be decoded.
  if (h.startsWith("::ffff:")) {
    const embedded = embeddedMappedV4(h);
    return embedded === null ? true : isPrivateIPv4(embedded);
  }
  return false;
}

/**
 * Validate a caller-supplied result-webhook URL. Requires an http/https scheme
 * and rejects hosts that resolve to (or literally are) a loopback, private,
 * link-local, or cloud-metadata address. This is a best-effort host-literal +
 * well-known-name guard, not a DNS-time SSRF check.
 */
export function validateWebhookUrl(raw: string): WebhookUrlCheck {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "webhookUrl is not a valid URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: "webhookUrl must use http or https" };
  }
  if (!isWebhookUrlCredentialFree(raw)) {
    return { ok: false, reason: "webhookUrl must not contain username or password credentials" };
  }
  // `URL` keeps IPv6 hosts in brackets; strip them for the literal check.
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host.length === 0) {
    return { ok: false, reason: "webhookUrl has no host" };
  }
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal")) {
    return { ok: false, reason: "webhookUrl host is not allowed" };
  }
  const ipVersion = isIP(host);
  if (ipVersion === 4 && isPrivateIPv4(host)) {
    return { ok: false, reason: "webhookUrl host is a private/reserved address" };
  }
  if (ipVersion === 6 && isPrivateIPv6(host)) {
    return { ok: false, reason: "webhookUrl host is a private/reserved address" };
  }
  return { ok: true };
}

/**
 * RFC 7230 header field-name: one or more `token` characters. Reject anything
 * else so a stored header name can never inject CRLF or extra fields into the
 * outbound webhook request.
 */
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** True when `name` is a syntactically valid HTTP header field-name. */
export function isValidHeaderName(name: string): boolean {
  return HEADER_NAME_RE.test(name);
}

const FORBIDDEN_CALLBACK_AUTH_HEADERS = new Set([
  "accept-charset",
  "accept-encoding",
  "access-control-request-headers",
  "access-control-request-method",
  "connection",
  "content-length",
  "cookie",
  "cookie2",
  "date",
  "dnt",
  "expect",
  "host",
  "idempotency-key",
  "keep-alive",
  "origin",
  "permissions-policy",
  "referer",
  "set-cookie",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "via",
  "x-http-method",
  "x-http-method-override",
  "x-method-override",
]);

/** True for a syntactically valid name the webhook transport does not own or forbid. */
export function isValidCallbackAuthHeaderName(name: string): boolean {
  if (!isValidHeaderName(name)) return false;
  const normalized = name.toLowerCase();
  return (
    !FORBIDDEN_CALLBACK_AUTH_HEADERS.has(normalized) &&
    !normalized.startsWith("access-control-request-") &&
    !normalized.startsWith("proxy-") &&
    !normalized.startsWith("sec-")
  );
}

/**
 * Auth values use visible ASCII plus space. This is narrower than HTTP's
 * historical field-value grammar, but every accepted value is an Undici
 * ByteString and cannot inject another header.
 */
const HEADER_VALUE_RE = /^[\x20-\x7e]*$/;

/** True when `value` is safe to pass as one HTTP header field-value. */
export function isValidHeaderValue(value: string): boolean {
  return HEADER_VALUE_RE.test(value);
}

/** Auth credentials are absent together or present as one valid nonempty pair. */
export function isValidCallbackAuthPair(
  header: string | null | undefined,
  value: string | null | undefined,
): boolean {
  const headerAbsent = header === null || header === undefined;
  const valueAbsent = value === null || value === undefined;
  if (headerAbsent || valueAbsent) return headerAbsent && valueAbsent;
  return (
    header.length > 0 &&
    value.length > 0 &&
    isValidCallbackAuthHeaderName(header) &&
    isValidHeaderValue(value)
  );
}
