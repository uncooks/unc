import { loginPath, safeNextPath } from "@/lib/safe-next-path";
import { isTenantOrigin, tenantOrigin, toCanonicalPath, type TenantHost } from "@/lib/tenant-host";

/** Relative returns stay on the default apex; only an admitted tenant needs an absolute URL. */
export function tenantAuthReturnUrl(
  path: string,
  tenant: TenantHost | null,
  origin: string,
): string {
  if (
    tenant?.tenantSlug &&
    isTenantOrigin(origin, tenant.policy) &&
    origin === tenantOrigin(tenant.policy.canonicalOrigin, tenant.tenantSlug)
  ) {
    return origin + path;
  }
  return path;
}

export function verificationResendCallback(next: string | null, tenant: TenantHost): string {
  const safe = safeNextPath(next);
  return loginPath(safe ? toCanonicalPath(safe, tenant.tenantSlug) : null);
}
