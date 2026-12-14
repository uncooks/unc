/**
 * JWT signing/verification for the preview proxy system.
 *
 * Two token types (distinguished by `aud` claim):
 *
 * 1. **Preview session token** (`aud: "preview"`):
 *    - Minted by `preview.createSession` tRPC procedure.
 *    - Delivered to the browser as a URL query param (`?preview_token=<jwt>`).
 *    - Verified by the proxy HTTP handler → exchanged for a host-scoped cookie.
 *    - Payload: `{ sub: userId, agentId }`.
 *    - Default TTL: 5 minutes (one-time exchange; the cookie has its own TTL).
 *
 * 2. **Tunnel token** (`aud: "preview-tunnel"`):
 *    - Minted alongside the `StartPreviewTunnel` command.
 *    - Runtime echoes it as `?token=` when dialling `/ws/preview-tunnel`.
 *    - Verified in `server.ts` before accepting the tunnel WS upgrade.
 *    - Payload: `{ sub: tunnelId, agentId }`.
 *    - Default TTL: 2 minutes (must connect before this expires).
 *
 * Secret: `PREVIEW_JWT_SECRET` env var; falls back to `BETTER_AUTH_SECRET`.
 * Both must be ≥ 16 chars (the auth secret is always ≥ 32).
 *
 * Cookie name constants are exported so the proxy handler and callers agree.
 */

import { SignJWT, jwtVerify } from "jose";
import { serverEnv } from "@/env/server";
import type { PreviewService } from "@/server/preview/host";

// ---------------------------------------------------------------------------
// Cookie constants (exported for proxy.ts and tests)
// ---------------------------------------------------------------------------

/** Cookie name used on the preview subdomain (host-scoped, not the main app). */
export const PREVIEW_COOKIE_NAME =
  process.env.NODE_ENV === "production" ? "__Secure-preview-session" : "preview-session";

/**
 * Return the service-specific cookie name for the preview session.
 * Dev-server keeps the legacy name for back-compat; playwright gets its own.
 */
export function previewCookieName(service: PreviewService): string {
  if (service === "playwright") {
    return process.env.NODE_ENV === "production"
      ? "__Secure-preview-session-playwright"
      : "preview-session-playwright";
  }
  return PREVIEW_COOKIE_NAME;
}

/** Query-param name used to carry the one-time preview session token. */
export const PREVIEW_TOKEN_PARAM = "preview_token";

// ---------------------------------------------------------------------------
// Secret
// ---------------------------------------------------------------------------

function getPreviewJwtSecret(): string {
  const env = serverEnv();
  const s = env.PREVIEW_JWT_SECRET ?? env.BETTER_AUTH_SECRET;
  if (process.env.VITEST === "true" && !s) {
    return "test-preview-jwt-secret-min16!!";
  }
  return s;
}

function encoder(secret: string): Uint8Array {
  return new TextEncoder().encode(secret);
}

// ---------------------------------------------------------------------------
// Preview session token (browser ↔ control-plane)
// ---------------------------------------------------------------------------

export interface PreviewTokenPayload {
  userId: string;
  agentId: string;
  service: PreviewService;
}

/**
 * Mint a short-lived preview session token.
 * Delivered in `?preview_token=<jwt>` on the preview subdomain URL.
 */
export async function signPreviewToken(
  payload: PreviewTokenPayload,
  ttl: string | number = "5m",
): Promise<string> {
  const secret = getPreviewJwtSecret();
  return new SignJWT({ agentId: payload.agentId, service: payload.service })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(payload.userId)
    .setAudience("preview")
    .setIssuedAt()
    .setExpirationTime(ttl)
    .sign(encoder(secret));
}

/**
 * Verify a preview session token.
 * Returns the payload on success; throws on invalid/expired token.
 */
export async function verifyPreviewToken(token: string): Promise<PreviewTokenPayload> {
  const secret = getPreviewJwtSecret();
  const { payload } = await jwtVerify(token, encoder(secret), {
    algorithms: ["HS256"],
    audience: "preview",
  });
  const userId = payload.sub;
  const agentId = payload.agentId;
  const service = payload.service;
  if (typeof userId !== "string" || !userId) {
    throw new Error("Preview token missing sub claim");
  }
  if (typeof agentId !== "string" || !agentId) {
    throw new Error("Preview token missing agentId claim");
  }
  if (service !== "dev-server" && service !== "playwright") {
    throw new Error("Preview token invalid service claim");
  }
  return { userId, agentId, service };
}

// ---------------------------------------------------------------------------
// Tunnel token (runtime → control-plane authentication)
// ---------------------------------------------------------------------------

export interface TunnelTokenPayload {
  attempt: string;
  tunnelId: string;
  agentId: string;
  service: PreviewService;
}

/**
 * Mint a tunnel authentication token.
 * Included in the `StartPreviewTunnel` command so the runtime can authenticate
 * itself when dialling `/ws/preview-tunnel?tunnelId=<id>&token=<jwt>`.
 */
export async function signTunnelToken(
  payload: TunnelTokenPayload,
  ttl: string | number = "2m",
): Promise<string> {
  const secret = getPreviewJwtSecret();
  return new SignJWT({
    agentId: payload.agentId,
    service: payload.service,
    attempt: payload.attempt,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(payload.tunnelId)
    .setAudience("preview-tunnel")
    .setIssuedAt()
    .setExpirationTime(ttl)
    .sign(encoder(secret));
}

/**
 * Verify a tunnel token (used in the `/ws/preview-tunnel` upgrade handler).
 * Throws on invalid/expired token.
 */
export async function verifyTunnelToken(token: string): Promise<TunnelTokenPayload> {
  const secret = getPreviewJwtSecret();
  const { payload } = await jwtVerify(token, encoder(secret), {
    algorithms: ["HS256"],
    audience: "preview-tunnel",
  });
  const tunnelId = payload.sub;
  const agentId = payload.agentId;
  const service = payload.service;
  if (typeof tunnelId !== "string" || !tunnelId) {
    throw new Error("Tunnel token missing sub claim");
  }
  if (typeof agentId !== "string" || !agentId) {
    throw new Error("Tunnel token missing agentId claim");
  }
  if (service !== "dev-server" && service !== "playwright") {
    throw new Error("Tunnel token invalid service claim");
  }
  if (typeof payload.attempt !== "string" || !payload.attempt)
    throw new Error("Tunnel token missing attempt claim");
  return { tunnelId, agentId, service, attempt: payload.attempt };
}

// ---------------------------------------------------------------------------
// Cookie serialisation helpers
// ---------------------------------------------------------------------------

/**
 * Build a `Set-Cookie` header string for the preview session cookie.
 * Host-scoped (no `Domain=` attribute), HttpOnly, SameSite=Lax.
 * `__Secure-` prefix enforces the `Secure` flag in production.
 *
 * Pass `cookieName` to override the default (e.g. for playwright service).
 */
export function serializePreviewCookie(
  token: string,
  cookieName: string = PREVIEW_COOKIE_NAME,
): string {
  const secure = process.env.NODE_ENV === "production";
  const parts = [
    `${cookieName}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    // 1-hour max-age; the JWT's own exp provides the actual security boundary
    "Max-Age=3600",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

/**
 * Parse the cookie value for the given cookie name from a raw Cookie header.
 * Defaults to `PREVIEW_COOKIE_NAME` for back-compat.
 */
export function parsePreviewCookie(
  cookieHeader: string,
  cookieName: string = PREVIEW_COOKIE_NAME,
): string | null {
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    if (name === cookieName) {
      return trimmed.slice(eqIdx + 1).trim();
    }
  }
  return null;
}
