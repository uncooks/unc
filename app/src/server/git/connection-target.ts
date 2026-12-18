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

// A closed, ordered range on the composite PK is one exact lookup, even for
// a missing grant. Keep LIMIT inside the correlated subquery: a hashed EXISTS
// or a filter on a small table can visit every other project's grants.
export function selectedGrantSql(integration: SQLWrapper, project: SQLWrapper, lock = false) {
  return sql`SELECT true FROM account_integration_projects
    WHERE (account_integration_id,project_id) >= (${integration},${project})
      AND (account_integration_id,project_id) <= (${integration},${project})
    ORDER BY account_integration_id,project_id LIMIT 1
    ${lock ? sql`FOR SHARE NOWAIT` : sql.empty()}`;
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
      OR coalesce((${selectedGrantSql(integration.id, target.projectId)}),false)
    )
  )`;
}
