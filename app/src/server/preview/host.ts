import { resolvePublicOrigin } from "@/server/lib/public-origin";

/**
 * Utilities for preview subdomain routing.
 *
 * Preview subdomains:
 *   - Dev-server:  `<agentId>.<baseHost>`           e.g. `42.app.example.com`
 *   - Playwright:  `<agentId>-playwright.<baseHost>` e.g. `42-playwright.app.example.com`
 *
 * The base host uses PREVIEW_BASE_HOST, then the hostname of UNC_PUBLIC_URL.
 *
 * Production requirements: wildcard DNS `*.<baseHost>` + wildcard TLS cert.
 * Local dev: `*.localhost` resolves to 127.0.0.1 in modern browsers without
 * extra DNS, so the feature works out-of-the-box with `PREVIEW_BASE_HOST=localhost`.
 */

export type PreviewService = "dev-server" | "playwright";

let _cachedBaseHost: string | null | undefined = undefined;

/** Return the base hostname (no protocol, no port), or null if unconfigured. */
export function resolvePreviewBaseHost(): string | null {
  if (_cachedBaseHost !== undefined) return _cachedBaseHost;

  // 1. Explicit env var (highest priority)
  if (process.env.PREVIEW_BASE_HOST) {
    _cachedBaseHost = process.env.PREVIEW_BASE_HOST.trim().toLowerCase();
    return _cachedBaseHost;
  }

  _cachedBaseHost = new URL(resolvePublicOrigin()).hostname.toLowerCase();
  return _cachedBaseHost;
}

/** Reset cache (tests only). */
export function _resetPreviewBaseHostCache(): void {
  _cachedBaseHost = undefined;
}

/**
 * Validate and normalise an agentId label: must be a positive decimal integer
 * within `Number.MAX_SAFE_INTEGER` range.  Returns the string label on success
 * or `null` on failure.
 */
function validateAgentIdLabel(label: string): string | null {
  if (!label || label.includes(".")) return null;
  if (!/^\d+$/.test(label)) return null;
  const n = Number(label);
  if (!Number.isSafeInteger(n) || n < 1) return null;
  return label;
}

/**
 * Parse a Host header into `{ agentId, service }` for any known preview
 * subdomain pattern.  Returns `null` when the host is not a preview subdomain.
 *
 * Recognised patterns:
 *   `<agentId>.<baseHost>`            → service = "dev-server"
 *   `<agentId>-playwright.<baseHost>` → service = "playwright"
 *
 * Validation:
 *  - Strips port suffix.
 *  - `agentId` must match `/^\d+$/`, positive integer, within safe-integer range.
 */
export function parsePreviewHost(
  host: string,
): { agentId: string; service: PreviewService } | null {
  const baseHost = resolvePreviewBaseHost();
  if (!baseHost) return null;

  // Strip port
  const colonIdx = host.lastIndexOf(":");
  const hostname = colonIdx !== -1 ? host.slice(0, colonIdx) : host;

  const suffix = `.${baseHost}`;
  if (!hostname.endsWith(suffix)) return null;

  const label = hostname.slice(0, hostname.length - suffix.length);

  // Try playwright pattern: `<agentId>-playwright`
  const pwMatch = /^(\d+)-playwright$/.exec(label);
  if (pwMatch) {
    const rawId = pwMatch[1] ?? "";
    const agentId = validateAgentIdLabel(rawId);
    if (!agentId) return null;
    return { agentId, service: "playwright" };
  }

  // Try dev-server pattern: `<agentId>` (single label, no dashes)
  const agentId = validateAgentIdLabel(label);
  if (!agentId) return null;
  return { agentId, service: "dev-server" };
}

/**
 * Given an HTTP `Host` header value (may include port), return the agentId
 * string if this is a valid preview subdomain (any service), otherwise null.
 *
 * Thin wrapper around `parsePreviewHost` that discards the service field.
 * Prefer `parsePreviewHost` when you also need the service discriminator.
 */
export function isPreviewHost(host: string): string | null {
  const parsed = parsePreviewHost(host);
  if (!parsed) return null;
  return parsed.agentId;
}

/** Build a preview origin with the canonical public origin protocol. */
export function buildPreviewOrigin(
  agentId: string,
  service: PreviewService = "dev-server",
): string {
  const baseHost = resolvePreviewBaseHost();
  if (!baseHost) throw new Error("Preview not configured (PREVIEW_BASE_HOST not set)");

  const proto = new URL(resolvePublicOrigin()).protocol.slice(0, -1);

  const subdomain = service === "playwright" ? `${agentId}-playwright` : agentId;
  return `${proto}://${subdomain}.${baseHost}`;
}
