import type { UrlPolicy } from "@/lib/tenant-host";
import { isAdmittedBrowserOrigin, normalizePublicOrigin } from "@/server/lib/public-origin";
import { parsePreviewHost, resolvePreviewBaseHost } from "@/server/preview/host";

/** Better Auth also reads this env directly, so enforce its constraints before serving requests. */
export function validateAdditionalAuthOrigins(
  canonicalOrigin: string,
  configured = process.env.BETTER_AUTH_TRUSTED_ORIGINS,
): void {
  if (!configured) return;
  const previewBase = resolvePreviewBaseHost();
  for (const entry of configured.split(",")) {
    const origin = normalizePublicOrigin(entry);
    if (origin && origin === entry && !/[?*]/.test(entry)) {
      if (origin === canonicalOrigin) continue;
      const { hostname } = new URL(origin);
      const host = hostname.replace(/\.$/, "");
      if (host !== previewBase && !parsePreviewHost(host)) continue;
    }
    throw new Error(
      "BETTER_AUTH_TRUSTED_ORIGINS must contain only exact non-preview HTTP(S) origins",
    );
  }
}

export function authTrustedOrigins(policy: UrlPolicy): (request?: Request) => string[] {
  const trusted = [policy.canonicalOrigin];
  if (process.env.DEV_SEED === "1" && [undefined, "development"].includes(process.env.NODE_ENV)) {
    trusted.push("http://localhost:*", "http://127.0.0.1:*");
  }
  return (request) => {
    const origin = request?.headers.get("origin");
    if (!origin || !isAdmittedBrowserOrigin(origin, policy)) return trusted;
    const normalized = normalizePublicOrigin(origin);
    return normalized && normalized !== policy.canonicalOrigin ? [...trusted, normalized] : trusted;
  };
}
