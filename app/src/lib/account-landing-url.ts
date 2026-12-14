import { isSubdomainEligibleSlug, tenantOrigin, type UrlPolicy } from "@/lib/tenant-host";

/** Global routes such as invitation and claim links carry their account in the token. */
export function accountLandingUrl(
  path: string,
  accountSlug: string,
  policy: UrlPolicy,
  origin = policy.canonicalOrigin,
): string {
  const base =
    policy.subdomains && origin === policy.canonicalOrigin && isSubdomainEligibleSlug(accountSlug)
      ? tenantOrigin(origin, accountSlug)
      : origin;
  return base + path;
}
