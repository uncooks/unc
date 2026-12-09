import { githubAppCoverageEligibleSql } from "../connection-candidates";
export { githubAppCoverageEligibleSql } from "../connection-candidates";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { accountIntegrations } from "@/server/db/schema";

/** `healthError` value of an installation whose last sync failed. It covers nothing until a sync succeeds. */
export const GITHUB_APP_SYNC_FAILED = "sync_failed";

/** `coverage @> [{"repoId": id}]`, served by `account_integrations_coverage_gin`. */
export function githubAppCoverageContainsSql(repoId: string): SQL {
  return sql`${accountIntegrations.coverage} @> jsonb_build_array(jsonb_build_object('repoId', ${repoId}::text))`;
}

/** Eligible installations of one account whose coverage contains the repository. */
export async function listInstallationsCoveringRepo(
  db: AppDb,
  input: { accountId: string; repoId: string },
): Promise<
  { id: string; externalId: string; lifecycleRevision: number; accessRevision: number }[]
> {
  const rows = await db
    .select({
      id: accountIntegrations.id,
      externalId: accountIntegrations.externalId,
      lifecycleRevision: accountIntegrations.lifecycleRevision,
      accessRevision: accountIntegrations.accessRevision,
    })
    .from(accountIntegrations)
    .where(
      and(
        eq(accountIntegrations.accountId, input.accountId),
        githubAppCoverageEligibleSql(),
        githubAppCoverageContainsSql(input.repoId),
      ),
    )
    .orderBy(accountIntegrations.id);
  return rows.flatMap((row) => (row.externalId ? [{ ...row, externalId: row.externalId }] : []));
}
