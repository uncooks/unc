import { isTenantOrigin, type UrlPolicy } from "@/lib/tenant-host";

/** Root-only HTTP origin, with URL canonicalization and no hidden path suffix. */
export function normalizePublicOrigin(value: string): string | null {
  if (value !== value.trim() || !/^https?:\/\/[^/\\?#]+\/?$/i.test(value)) return null;
  try {
    const url = new URL(value);
    if (!url.hostname || url.hostname === "." || url.username || url.password) return null;
    if (url.href !== `${url.origin}/`) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** Admit browser requests only from the configured app origin or an enabled tenant origin. */
export function isAdmittedBrowserOrigin(
  origin: string | null | undefined,
  policy: UrlPolicy,
): boolean {
  const normalized = origin ? normalizePublicOrigin(origin) : null;
  return (
    normalized !== null &&
    (normalized === policy.canonicalOrigin || isTenantOrigin(normalized, policy))
  );
}

/** Reads the canonical public origin from runtime configuration. */
export function resolvePublicOrigin(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const value = env.UNC_PUBLIC_URL;
  if (value) {
    const normalized = normalizePublicOrigin(value);
    if (!normalized) throw new Error("Invalid UNC_PUBLIC_URL: expected an HTTP(S) origin");
    return normalized;
  }
  if (env.NODE_ENV === "production") throw new Error("UNC_PUBLIC_URL is required in production");
  return "http://localhost:3000";
}

export function validatePublicOriginConfiguration(): void {
  resolvePublicOrigin();
}
