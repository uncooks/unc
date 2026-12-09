import { createHmac, timingSafeEqual } from "node:crypto";
import { splitSetCookieHeader } from "better-auth/cookies";
import type { OutgoingHttpHeaders } from "node:http";
import { serverEnv } from "@/env/server";

function isInstanceSignedCookie(part: string, secrets: ReadonlySet<string>): boolean {
  const separator = part.indexOf("=");
  if (separator <= 0) return false;
  let value = part.slice(separator + 1).trim();
  if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  try {
    value = decodeURIComponent(value);
  } catch {
    // Match Better Call's parser, which keeps malformed escape sequences literal.
  }
  const dot = value.lastIndexOf(".");
  const signature = value.slice(dot + 1);
  if (dot < 1 || signature.length !== 44 || !signature.endsWith("=")) return false;
  let bytes: Buffer;
  try {
    bytes = Buffer.from(atob(signature), "latin1");
  } catch {
    return false;
  }
  if (bytes.length !== 32) return false;
  const token = value.slice(0, dot);
  for (const secret of secrets) {
    if (timingSafeEqual(bytes, createHmac("sha256", secret).update(token).digest())) return true;
  }
  return false;
}

function authCookieSecrets(): ReadonlySet<string> {
  const secrets = new Set([serverEnv().BETTER_AUTH_SECRET]);
  // Better Auth signs with the first versioned key when rotation is configured.
  // Also strip cookies issued with other configured keys or the legacy secret.
  for (const entry of (process.env.BETTER_AUTH_SECRETS ?? "").split(",")) {
    const separator = entry.indexOf(":");
    const secret = separator >= 0 ? entry.slice(separator + 1).trim() : "";
    if (secret) secrets.add(secret);
  }
  return secrets;
}

/** Keep preview app cookies, including independently signed cookies of the same name. */
export function stripInstanceAuthCookies(headers: Record<string, string>): void {
  const cookie = headers.cookie;
  if (!cookie) return;
  const secrets = authCookieSecrets();
  const parts = cookie.split(";");
  const kept = parts.filter((part) => !isInstanceSignedCookie(part, secrets));
  if (kept.length === parts.length) return;
  const forwarded = kept
    .map((part) => part.trim())
    .filter(Boolean)
    .join("; ");
  if (forwarded) headers.cookie = forwarded;
  else Reflect.deleteProperty(headers, "cookie");
}

export function filterPreviewResponseCookies(headers: Record<string, string>): OutgoingHttpHeaders {
  const cookies = headers["set-cookie"];
  if (!cookies || !serverEnv().UNC_ACCOUNT_SUBDOMAINS) return headers;
  const safe = splitSetCookieHeader(cookies).filter(
    (cookie) => !/;\s*domain\s*(?:=|;|$)/i.test(cookie),
  );
  Reflect.deleteProperty(headers, "set-cookie");
  return safe.length > 0 ? { ...headers, "set-cookie": safe } : headers;
}
