import { and, eq, isNotNull, or } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  accountIntegrations as integrations,
  accountIntegrationProjects as grants,
  projects,
} from "@/server/db/schema";
import { publishProjectChanged } from "@/server/engine/user-signals";
import type { Tx } from "@/server/task-state/tx";

/** Snapshot under the integration lock, before a grant rewrite or cascading delete. */
export async function grantedRepositoryProjects(tx: Tx, integrationId: string) {
  const rows = await tx
    .select({ id: projects.id })
    .from(integrations)
    .innerJoin(projects, eq(projects.accountId, integrations.accountId))
    .leftJoin(
      grants,
      and(
        eq(grants.accountId, integrations.accountId),
        eq(grants.accountIntegrationId, integrations.id),
        eq(grants.projectId, projects.id),
      ),
    )
    .where(
      and(
        eq(integrations.id, integrationId),
        or(eq(integrations.accessMode, "all_projects"), isNotNull(grants.projectId)),
      ),
    );
  return rows.map(({ id }) => id);
}

/** Publish only after commit, through the normal project reader audience. */
export async function publishRepositoryGrantLoss(db: AppDb, projectIds: readonly string[]) {
  for (const id of projectIds) await publishProjectChanged(db, id);
}
