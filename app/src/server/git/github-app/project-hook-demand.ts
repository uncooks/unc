import type { SQL, SQLWrapper } from "drizzle-orm";
import { forgeDueObservationSql } from "@/server/git/forge-due-sql";
import { gateForgeDueDemand } from "@/server/git/forge-retry";
import { inArray, sql } from "drizzle-orm";
import { projectHookReconciles, projects } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

/** Fresh demand starts a retry episode and preserves any running worker's lease. */
export async function armProjectHookReconcile(tx: AppDbOrTx, projectIds: readonly string[]) {
  const ids = [...new Set(projectIds)].sort();
  if (ids.length === 0) return;
  const owners = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      sql`${inArray(projects.id, ids)} and not exists(select from project_git_remotes r where r.project_id=${projects.id})`,
    )
    .orderBy(projects.id)
    .for("no key update");
  if (owners.length === 0) return;
  const write = tx
    .insert(projectHookReconciles)
    .values(
      owners.map(({ id }) => ({
        projectId: id,
        demandGeneration: 1,
        dueAt: dbNow(),
      })),
    )
    .onConflictDoUpdate({
      target: projectHookReconciles.projectId,
      targetWhere: sql`remote_id is null`,
      set: {
        demandGeneration: sql`${projectHookReconciles.demandGeneration} + 1`,
        dueAt: dbNow(),
        retryAttempts: 0,
        retryFirstFailedAt: null,
        retryNotBefore: null,
        retryGaveUpAt: null,
        retryLastError: null,
        updatedAt: dbNow(),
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
    id: projectHookReconciles.projectId,
    observed: forgeDueObservationSql(
      "project_hook_reconciles",
      sql`${projectHookReconciles.projectId}`,
      true,
    ),
  });
  for (const row of armed)
    if (row.observed)
      await gateForgeDueDemand(tx, "project_hook_reconciles", row.id, undefined, true);
}
