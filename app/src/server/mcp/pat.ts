import { createHash, randomBytes } from "crypto";

export const PAT_PREFIX = "unc_pat_";

export interface PatComponents {
  /** Full raw token string (only returned at creation / refresh time, never stored). */
  raw: string;
  /** SHA-256 hex digest of `raw`. Stored in DB. */
  hash: string;
  /** Last 4 characters of `raw`, for display only. */
  lastFour: string;
  /** The fixed prefix segment, i.e. `PAT_PREFIX`. */
  prefix: string;
}

/**
 * Generate a new PAT.
 * Format: `unc_pat_<24 random bytes as base64url>`.
 */
export function generatePat(): PatComponents {
  const raw = PAT_PREFIX + randomBytes(24).toString("base64url");
  const hash = hashPat(raw);
  const lastFour = raw.slice(-4);
  return { raw, hash, lastFour, prefix: PAT_PREFIX };
}

/** SHA-256 hex digest of a raw PAT string. */
export function hashPat(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

/** Returns true when the bearer token looks like a PAT (has the PAT prefix). */
export function isPat(token: string): boolean {
  return token.startsWith(PAT_PREFIX);
}
