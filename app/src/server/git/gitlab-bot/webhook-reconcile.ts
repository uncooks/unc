import type { SQL, SQLWrapper } from "drizzle-orm";
import { forgeDueObservationSql } from "@/server/git/forge-due-sql";
import { gateForgeDueDemand } from "@/server/git/forge-retry";
import { sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { MILLISECOND_NOW, projectWebhookReconciles as reconciles } from "@/server/db/schema";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

const now = MILLISECOND_NOW;

/**
 * Arms a due-now hook reconcile for each project. Demand merges behind an
 * active retry gate. A row that gave up starts a new retry episode, because
 * the credential selection changed since.
 */
export async function armProjectWebhookReconciles(
  tx: Tx,
  projectIds: readonly string[],
): Promise<void> {
  if (!projectIds.length) return;
  const ids = (
    await tx.execute<{ id: string }>(
      sql`select id from projects p where id in ${[...new Set(projectIds)]} and not exists(select from project_git_remotes r where r.project_id=p.id) order by p.id for no key update`,
    )
  ).rows.map((r) => r.id);
  if (!ids.length) return;
  const gaveUp = sql`${reconciles.retryGaveUpAt} IS NOT NULL`;
  const write = tx
    .insert(reconciles)
    .values(ids.map((projectId) => ({ projectId, dueAt: now, updatedAt: now })))
    .onConflictDoUpdate({
      target: reconciles.projectId,
      set: {
        dueAt: sql`CASE WHEN ${gaveUp} THEN ${now}
          ELSE greatest(least(${reconciles.dueAt}, ${now}), ${reconciles.retryNotBefore}) END`,
        retryAttempts: sql`CASE WHEN ${gaveUp} THEN 0 ELSE ${reconciles.retryAttempts} END`,
        retryFirstFailedAt: sql`CASE WHEN ${gaveUp} THEN NULL::timestamptz ELSE ${reconciles.retryFirstFailedAt} END`,
        retryNotBefore: sql`CASE WHEN ${gaveUp} THEN NULL::timestamptz ELSE ${reconciles.retryNotBefore} END`,
        retryLastError: sql`CASE WHEN ${gaveUp} THEN NULL::text ELSE ${reconciles.retryLastError} END`,
        retryGaveUpAt: sql`NULL::timestamptz`,
        updatedAt: now,
      },
    });
  // The DB/transaction union exposes only the common no-argument overload.
  const returning = write as typeof write & {
    returning(fields: {
      id: SQLWrapper;
      observed: SQL<boolean>;
    }): Promise<{ id: string; observed: boolean }[]>;
  };
  const armed = await returning.returning({
    id: reconciles.projectId,
    observed: forgeDueObservationSql(
      "project_webhook_reconciles",
      sql`${reconciles.projectId}`,
      true,
    ),
  });
  for (const row of armed)
    if (row.observed)
      await gateForgeDueDemand(tx, "project_webhook_reconciles", row.id, undefined, true);
}

/**
 * Arms the reconcile for the account's GitLab projects without a GitLab
 * project id, so a bot that covers them resolves it. A successful Refresh
 * calls this whatever changed, which restarts a resolution that gave up
 * while only old runtimes were connected.
 */
export async function armUnresolvedGitlabProjects(tx: Tx, accountId: string): Promise<void> {
  const rows = await tx.execute<{ id: string }>(sql`
    SELECT id FROM projects
    WHERE account_id = ${accountId}
      AND git_provider = 'gitlab'
      AND repo_url IS NOT NULL
      AND forge_repo_id IS NULL
  `);
  await armProjectWebhookReconciles(
    tx,
    rows.rows.map((row) => row.id),
  );
}
