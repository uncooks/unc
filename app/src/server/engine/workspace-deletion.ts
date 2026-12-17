import { sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

export const workspaceDeletionSchema = z.object({ requestId: z.string(), token: z.string() });
export type WorkspaceDeletion = z.infer<typeof workspaceDeletionSchema>;
export const invalidationOwnerSchema = z.union([
  workspaceDeletionSchema,
  z.object({ scalarProjectId: z.string() }),
]);
export type InvalidationOwner = z.infer<typeof invalidationOwnerSchema>;

// Resolve the deletion owner independently of the sweep that leased the effect.
// Take the account lock before inspecting the clock: account acceptance parks
// project requests but preserves any live child lease.
export async function workspaceDispatchAllowed(
  tx: AppDbOrTx,
  taskId: string,
  agentId: number | undefined,
  claim?: InvalidationOwner,
) {
  const account = await tx.execute<{ id: string; deleting: boolean }>(sql`
  select a.id, a.deletion_started_at is not null deleting
  from tasks t join projects p on p.id=t.project_id join accounts a on a.id=p.account_id
  where t.id=${taskId} for share of a`);
  const owner = account.rows[0];
  if (!owner) return false;
  const scope =
    agentId === undefined
      ? sql`p.id=t.project_id`
      : sql`(p.id=t.project_id or exists(
  select from agents x where x.id=${agentId} and x.task_id=t.id and
  p.id in (x.execution_project_id,x.execution_repo->>'projectId')))`;
  const projects = await tx.execute<{ id: string }>(sql`
  select p.id from projects p, tasks t where t.id=${taskId} and p.account_id=${owner.id}
  and p.canvas_deletion_started_at is not null and ${scope} order by p.id for share of p`);
  const ids = owner.deleting ? [owner.id] : projects.rows.map((p) => p.id);
  if (!ids.length) return !claim;
  const staged = claim && "token" in claim ? claim : undefined;
  const requests = await tx.execute<{ id: string; live: boolean }>(sql`
  select id, (claim_token=${staged?.token ?? null} and claim_until>clock_timestamp() and blocked_reason is null) live
  from hard_deletion_requests where account_id=${owner.id} and id in ${ids} and kind=${owner.deleting ? "account" : "project"}
  order by id for share`);
  // Scalar project teardown drives its own invalidation without a staged lease.
  if (claim && "scalarProjectId" in claim)
    return !owner.deleting && requests.rows.some((r) => r.id === claim.scalarProjectId);
  return staged
    ? requests.rows.some((r) => r.id === staged.requestId && r.live)
    : !requests.rows.length;
}

// Account, project and request rows stay locked, but waiting on task or
// execution owners still consumes the claim's time budget.
export async function deletionLeaseLive(tx: AppDbOrTx, claim: WorkspaceDeletion) {
  const result =
    await tx.execute(sql`select 1 from hard_deletion_requests where id=${claim.requestId}
 and claim_token=${claim.token} and claim_until>clock_timestamp() and blocked_reason is null`);
  return result.rows.length === 1;
}
