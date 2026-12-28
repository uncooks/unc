import { sql, type SQL } from "drizzle-orm";
import { projectLoops, projectSubscriptions, type forgeCiHeadStates } from "@/server/db/schema";

type Head = typeof forgeCiHeadStates.$inferSelect;

/** Inventories no running pipeline can still change. */
const TERMINAL_CI_INVENTORY = ["passed", "failed", "cancelled", "empty"] as const;

export function terminalCiInventory(status: Head["inventoryStatus"]): boolean {
  return TERMINAL_CI_INVENTORY.some((terminal) => terminal === status);
}

/**
 * The head has a verdict for its latest demand. Coverage alone is not one: a
 * read of a running pipeline covers its demand too.
 */
export function settledCiHead(
  row: Pick<Head, "coveredDemandRevision" | "demandRevision" | "inventoryStatus" | "pendingSince">,
): boolean {
  return (
    row.coveredDemandRevision === row.demandRevision &&
    terminalCiInventory(row.inventoryStatus) &&
    row.pendingSince === null
  );
}

/**
 * A provider can list a run after its webhook. Reads for create loops allow for
 * that until this long after the latest demand.
 */
const LOOP_FOLLOW_UP_WINDOW_MS = 10 * 60_000;

export function loopFollowUpEnd(row: Pick<Head, "updatedAt">): number {
  return row.updatedAt.getTime() + LOOP_FOLLOW_UP_WINDOW_MS;
}

/** {@link settledCiHead} for the row aliased `h`. */
export function settledCiHeadSql(h: SQL) {
  return sql<boolean>`((${h}.covered_demand_revision=${h}.demand_revision
    AND ${h}.inventory_status IN (${sql.join(
      TERMINAL_CI_INVENTORY.map((status) => sql`${status}`),
      sql`,`,
    )}) AND ${h}.pending_since IS NULL) IS TRUE)`;
}

/**
 * The attached remote `r` has an enabled create loop on its own CI. Stored rows
 * only: losing a grant is reversible, so it removes the reader and keeps this
 * witness. Switching the automation or the loop off removes both.
 */
export const loopSubscriptionOnRemote = sql`${projectSubscriptions.accountId}=r.account_id
  AND ${projectSubscriptions.projectId}=r.project_id
  AND ${projectSubscriptions.provider}=r.git_provider::text
  AND ${projectSubscriptions.connectionKey}=r.forge_automation->>'connectionKey'
  AND ${projectSubscriptions.eventTypes} @> ARRAY[r.git_provider::text || '.ci']
  AND ${projectSubscriptions.enabled}
  AND ${projectSubscriptions.authorityConfig}#>>'{repository,host}'=split_part(r.origin,'://',2)
  AND ${projectSubscriptions.authorityConfig}#>>'{repository,id}'=r.forge_repo_id
  AND ${projectLoops.id}=${projectSubscriptions.loopId}
  AND ${projectLoops.projectId}=r.project_id AND ${projectLoops.action}='create'
  AND ${projectLoops.enabled} AND ${projectLoops.deletedAt} IS NULL
  AND r.state='attached' AND r.forge_automation->>'provider'=r.git_provider::text
  AND r.forge_automation->>'host'=split_part(r.origin,'://',2)
  AND r.forge_automation->>'repositoryId'=r.forge_repo_id`;

export function loopWitnessSql() {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${projectSubscriptions}, ${projectLoops}
    WHERE ${loopSubscriptionOnRemote})`;
}

/** The attached remote `r` holds the repository of the head aliased `h`. */
export function remoteOnHeadSql(h: SQL) {
  return sql`r.account_id=${h}.account_id AND r.state='attached'
    AND r.git_provider=${h}.provider AND r.forge_repo_id=${h}.forge_repo_id
    AND split_part(r.origin,'://',2)=${h}.host`;
}

/** Some project of the head aliased `h` has a create loop for its CI. */
export function loopHeadSql(h: SQL) {
  return sql<boolean>`EXISTS (SELECT 1 FROM project_git_remotes r
    JOIN projects p ON p.id=r.project_id AND p.account_id=r.account_id
      AND p.canvas_deletion_started_at IS NULL
    WHERE r.project_id=ANY(${h}.project_ids) AND ${remoteOnHeadSql(h)} AND ${loopWitnessSql()})`;
}
