import { eq, sql, type SQL } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";
import { accounts, forgeIdentityPrompts as prompts } from "@/server/db/schema";
import type { TasklessExpiryEntry } from "@/server/scheduler/taskless-expiry";
import { forgePromptCoordinatesSchema } from "./contracts";

/** Read after taking the account gate shared with first bind and inbox handoff. */
export async function replayable(tx: Tx, account: string, match: SQL) {
  const result = await tx.execute(sql`
 with snapshots as (
  select remote_retry->'forgeRouting' as frozen from webhook_deliveries
   where scope='remote' and remote_retry#>>'{target,accountId}'=${account}
    and (remote_outcome is null or recovery_claim_token is not null or claim_token is not null)
  union all
  select source->'forgeRouting' from webhook_installation_targets
   where account_id=${account} and (outcome is null or claim_token is not null)
 )
 select 1 from snapshots cross join lateral jsonb_array_elements(frozen->'occurrences') as occurrence
 where frozen#>>'{authority,accountId}'=${account} and ${match} limit 1`);
  return result.rows.length > 0;
}

export const expirePrompt: NonNullable<TasklessExpiryEntry["handler"]> = async (
  tx,
  candidate,
  guards,
) => {
  const id = candidate.keys[0];
  if (!id) return false;
  const [row] = await tx.select().from(prompts).where(eq(prompts.id, id));
  if (!row) return false;
  if (!row.coordinates.prompt) return (await guards.lock()) && guards.delete();
  if (row.state !== "sent") return false;
  const [account] = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.id, row.accountId))
    .for("share", { skipLocked: true });
  if (!account || !(await guards.lock())) return false;
  const c = forgePromptCoordinatesSchema.safeParse(row.coordinates).data;
  if (!c) return false;
  const provider = c.authority.provider;
  const target = JSON.stringify({ kind: c.targetKind, number: c.number });
  if (
    (
      await tx.execute(sql`select 1 where ${guards.now}<${c.prompt.expiresAt}::timestamptz or exists(
 select from integration_inbox i join integration_inbox_deliveries d on d.inbox_id=i.id
 where i.account_id=${row.accountId} and i.provider=${provider} and i.actor->>'providerUserId'=${row.providerUserId}
 and i.access_target#>>'{frozen,authority,repository,host}'=${row.host} and i.access_target#>>'{frozen,authority,repository,id}'=${row.repoId}
 and i.payload->'target' @> ${target}::jsonb and d.status<>'settled')`)
    ).rows.length
  )
    return false;
  if (
    await replayable(
      tx,
      row.accountId,
      sql`frozen#>>'{authority,provider}'=${provider}
 and frozen#>>'{authority,repository,host}'=${row.host} and frozen#>>'{authority,repository,id}'=${row.repoId}
 and occurrence#>>'{envelope,actor,providerUserId}'=${row.providerUserId} and occurrence#>'{payload,target}' @> ${target}::jsonb`,
    )
  )
    return false;
  return guards.delete();
};
