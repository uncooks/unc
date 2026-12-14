import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

/** SQL expressions naming the repository a connection is resolved for. */
export interface ConnectionTargetSql {
  /** NULL before the project exists (create, probe without a project). */
  projectId: SQL;
  accountId: SQL;
  provider: SQL;
  repoUrl: SQL;
  forgeRepoId: SQL;
}

/**
 * The integration-level coverage rule every source applies: same account, not
 * disabled, and either all-projects access or a grant for the target project.
 * A NULL project id matches all-projects access only.
 */
export function coverageIntegrationEligibleSql(
  integration: {
    id: SQLWrapper;
    accountId: SQLWrapper;
    disabledAt: SQLWrapper;
    accessMode: SQLWrapper;
  },
  target: ConnectionTargetSql,
) {
  return sql`(
    ${integration.accountId} = ${target.accountId}
    AND ${integration.disabledAt} IS NULL
    AND (
      ${integration.accessMode} = 'all_projects'
      OR EXISTS (
        SELECT 1 FROM account_integration_projects aip
        WHERE aip.account_integration_id = ${integration.id}
          AND aip.project_id = ${target.projectId}
        OFFSET 0
      )
    )
  )`;
}
