import { headers } from "next/headers";
import { parseTenantHost, type TenantHost } from "@/lib/tenant-host";
import { getUrlPolicy } from "./url-policy";

export async function getRequestTenant(requestHeaders?: Headers): Promise<TenantHost> {
  const policy = getUrlPolicy();
  return {
    policy,
    tenantSlug: parseTenantHost((requestHeaders ?? (await headers())).get("host"), policy),
  };
}
