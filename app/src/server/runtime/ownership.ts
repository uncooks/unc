import { sql, type SQL } from "drizzle-orm";
import { members } from "@/server/db/schema";

export type RuntimeKind = "shared" | "dedicated";

export function runtimeKind(runtime: { assigneeUserId: string | null }): RuntimeKind {
  return runtime.assigneeUserId === null ? "shared" : "dedicated";
}

export function runtimeInAccountSql(runtimeAlias: string, accountId: SQL): SQL<boolean> {
  return sql<boolean>`${sql.identifier(runtimeAlias)}.account_id = ${accountId}`;
}

/** A persisted task uses its creator's assignment, independent of viewer membership. */
export function runtimeTaskEligibleSql(
  runtimeAlias: string,
  accountId: SQL,
  creatorId: SQL,
): SQL<boolean> {
  const runtime = sql.identifier(runtimeAlias);
  return sql<boolean>`${runtimeInAccountSql(runtimeAlias, accountId)}
    AND (${runtime}.assignee_user_id IS NULL OR ${runtime}.assignee_user_id = ${creatorId})`;
}

/** User-facing admission additionally requires the acting user's current membership. */
export function runtimeActorEligibleSql(
  runtimeAlias: string,
  accountId: SQL,
  actorId: SQL,
): SQL<boolean> {
  return sql<boolean>`${runtimeTaskEligibleSql(runtimeAlias, accountId, actorId)}
    AND EXISTS (
      SELECT 1 FROM ${members} AS runtime_actor_member
      WHERE runtime_actor_member.organization_id = ${accountId}
        AND runtime_actor_member.user_id = ${actorId}
    )`;
}

export function sharedFirstOrderSql(runtimeAlias: string): SQL {
  return sql`(${sql.identifier(runtimeAlias)}.assignee_user_id IS NOT NULL) ASC`;
}
