import { and, asc, eq } from "drizzle-orm";
import { isSubdomainEligibleSlug, type TenantHost } from "@/lib/tenant-host";
import { getDb, type AppDb } from "@/server/db/client";
import { accountIntegrations, accounts } from "@/server/db/schema";

export async function loadTenantLogin({ policy, tenantSlug }: TenantHost, db?: AppDb) {
  if (!policy.subdomains || !tenantSlug || !isSubdomainEligibleSlug(tenantSlug)) return null;
  const rows = await (db ?? getDb())
    .select({ id: accountIntegrations.id, host: accountIntegrations.externalId })
    .from(accounts)
    .leftJoin(
      accountIntegrations,
      and(
        eq(accountIntegrations.accountId, accounts.id),
        eq(accountIntegrations.provider, "gitlab_instance"),
      ),
    )
    .where(eq(accounts.slug, tenantSlug))
    .orderBy(asc(accountIntegrations.externalId), asc(accountIntegrations.id));
  return {
    accountSlug: tenantSlug,
    exists: rows.length > 0,
    gitlabInstances: rows.flatMap(({ id, host }) =>
      id && host ? [{ providerId: `gitlab:${id}`, host }] : [],
    ),
  };
}
