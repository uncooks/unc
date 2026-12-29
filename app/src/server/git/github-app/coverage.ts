export { githubAppCoverageEligibleSql } from "../connection-candidates";
import { sql, type SQL } from "drizzle-orm";
import { accountIntegrations } from "@/server/db/schema";

/** `healthError` value of an installation whose last sync failed. It covers nothing until a sync succeeds. */
export const GITHUB_APP_SYNC_FAILED = "sync_failed";

/** `coverage @> [{"repoId": id}]`, served by `account_integrations_coverage_gin`. */
export function githubAppCoverageContainsSql(repoId: string): SQL {
  return sql`${accountIntegrations.coverage} @> jsonb_build_array(jsonb_build_object('repoId', ${repoId}::text))`;
}
