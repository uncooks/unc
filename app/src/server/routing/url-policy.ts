import { z } from "zod";
import { subdomainsEnabled, type UrlPolicy } from "@/lib/tenant-host";
import { resolvePublicOrigin } from "@/server/lib/public-origin";

/** Keep configuration and its e2e fingerprint on the same boolean parser. */
export const accountSubdomainsEnv = z
  .enum(["true", "false", "1", "0"])
  .optional()
  .transform((value) => value === "true" || value === "1");

export function getUrlPolicy(): UrlPolicy {
  const canonicalOrigin = resolvePublicOrigin();
  return {
    canonicalOrigin,
    subdomains: subdomainsEnabled({
      UNC_ACCOUNT_SUBDOMAINS: accountSubdomainsEnv.parse(process.env.UNC_ACCOUNT_SUBDOMAINS),
      UNC_PUBLIC_URL: canonicalOrigin,
    }),
  };
}
