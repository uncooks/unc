import { resolvePublicOrigin } from "@/server/lib/public-origin";
import { jwtVerify, SignJWT } from "jose";
import { serverEnv } from "@/env/server";
import type { RuntimeAdapterType } from "@/lib/adapter-types";

/** Capability tokens and runtime URLs for agent-session ZIP exports. */

/**
 * The control plane's half of `manifest.json`. The runtime writes this verbatim
 * as the manifest's base and merges in what it learned while collecting (which
 * transcript files it found, what it could not read), so the field set here is
 * the part that is true regardless of what the runtime managed to do.
 */
export interface SessionExportManifestBase {
  exportId: string;
  taskId: string;
  agentId: number;
  /** Per-task wire name, e.g. "coordinator" / "ts_2". */
  agentName: string;
  adapter: RuntimeAdapterType;
  sessionId: string | null;
  exportedAt: string;
}

/** Audience claim separating export capabilities from every other HS256 token we mint. */
const SESSION_EXPORT_AUDIENCE = "session-export";

/**
 * Default capability lifetime. Far longer than an upload's needs: the runtime
 * has to pull the whole event stream, read the transcript tree off disk, build
 * the ZIP and stream it back, and real transcripts run to tens of megabytes.
 */
const DEFAULT_TTL_SEC = 900;

// ——— JWT token helpers ———

function getSessionExportJwtSecret(): Uint8Array {
  // Reuse the MCP JWT secret, as upload tokens do. The audience claim — not a
  // separate secret — is what separates the capability families.
  const s = process.env.MCP_SESSION_JWT_SECRET;
  if (s && s.length >= 16) return new TextEncoder().encode(s);
  if (process.env.VITEST === "true" || process.env.NODE_ENV === "test") {
    return new TextEncoder().encode("test-mcp-jwt-secret-min-16-chars!!");
  }
  throw new Error("MCP_SESSION_JWT_SECRET must be set and at least 16 characters");
}

/**
 * Sign a short-lived JWT granting a runtime access to one export's endpoints.
 * Token payload: `{ sub: exportId, aud: "session-export" }`.
 */
export async function signSessionExportToken(
  exportId: string,
  ttlSec: number = DEFAULT_TTL_SEC,
): Promise<string> {
  const secret = getSessionExportJwtSecret();
  return new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(exportId)
    .setAudience(SESSION_EXPORT_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(String(ttlSec) + "s")
    .sign(secret);
}

/**
 * Verify an export token. Returns `{ exportId }` on success, `null` on failure.
 *
 * Callers MUST additionally check the returned `exportId` against the id in the
 * request path: the token authorizes exactly one export, and accepting any
 * valid token for any path would let one export's capability read another's
 * events. This mirrors the exact-id binding in `api/upload/[id]/route.ts`.
 */
export async function verifySessionExportToken(
  token: string,
): Promise<{ exportId: string } | null> {
  try {
    const secret = getSessionExportJwtSecret();
    const { payload } = await jwtVerify(token, secret, {
      algorithms: ["HS256"],
      audience: SESSION_EXPORT_AUDIENCE,
    });
    const exportId = payload.sub;
    if (typeof exportId !== "string" || exportId.length === 0) return null;
    return { exportId };
  } catch {
    return null;
  }
}

// ——— URL helpers ———

/**
 * Build the two short-lived URLs a runtime uses to complete an export:
 * `eventsUrl` (GET the agent's event feed as NDJSON) and `uploadUrl` (POST the
 * finished ZIP back).
 *
 * Origin resolution is identical to `runtimeUploadUrl` — and for the same
 * reason: `RUNTIME_UPLOAD_ORIGIN` is the server-to-server base URL, distinct
 * from the browser-facing origin so a co-located runtime can bypass public
 * hairpin DNS.
 */
export async function runtimeSessionExportUrls(
  exportId: string,
): Promise<{ eventsUrl: string; uploadUrl: string }> {
  const origin = (serverEnv().RUNTIME_UPLOAD_ORIGIN ?? resolvePublicOrigin()).replace(/\/$/, "");
  const token = await signSessionExportToken(exportId);
  const id = encodeURIComponent(exportId);
  const q = `token=${encodeURIComponent(token)}`;
  return {
    eventsUrl: `${origin}/api/session-export/${id}/events?${q}`,
    uploadUrl: `${origin}/api/session-export/${id}?${q}`,
  };
}

// Export id validation

/**
 * Crockford base32 as `ulid()` emits it: 26 chars, no `I`/`L`/`O`/`U`.
 *
 * Export ids are ALWAYS minted by `ulid()`, so the strict shape costs nothing
 * and states the invariant where it can be enforced.
 */
const EXPORT_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** Export routes and object-key prefixes accept ULIDs in Crockford base32. */
export function isValidExportId(exportId: string): boolean {
  return EXPORT_ID_RE.test(exportId);
}
