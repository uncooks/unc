import { and, eq, inArray, sql } from "drizzle-orm";
import { projectGitRemotes as remotes } from "@/server/db/schema";
import {
  cancelStagedForgeRepositoryFactsForDeletion,
  hasPendingForgeRepositoryFacts,
} from "@/server/integrations/forge/staged-repository-facts";
import type { Tx } from "@/server/task-state/tx";
import { createRemoteHookCleanup } from "./remote-hook-cleanup";
import { remoteHookDelivery } from "./remote-hook-delivery";
import { remoteHookDispatch } from "./remote-hook-dispatch";
import { createRemoteHookRegistration } from "./remote-hook-registration";
import { remoteWorkBlockers } from "./remote-settings";
import { legacyOriginId } from "./legacy-authority";
import type { RemoteRef } from "./remote-connection";

// The copied scalar pointer is not a second delete target. A matching original
// or its terminal deletion journal must prove custody throughout teardown.
export async function residualHookCustody(tx: Tx, ids: readonly string[]) {
  if (!ids.length) return false;
  const pending = await tx.execute(sql`
    select id from project_webhook_registrations where project_id in ${ids}
      and remote_id is null and (state <> 'retired' or provider_dispatch_lease_until > clock_timestamp()
        or (manual_block is not null and manual_resolution is null))
    union all select id from project_hook_cleanups where project_id in ${ids} and remote_id is null
      and (completed_at is null or claim_until > clock_timestamp() or provider_dispatch_lease_until > clock_timestamp())
    limit 1`);
  if (pending.rows.length) return true;
  const pointers = await tx.execute<{ account_id: string; id: string }>(sql`
    select account_id,id from projects where id in ${ids} and (webhook_id is not null or webhook_secret_ciphertext is not null)`);
  for (const p of pointers.rows) {
    const original = legacyOriginId({ accountId: p.account_id, projectId: p.id });
    const proof =
      await tx.execute(sql`select r.id from project_git_remotes r join projects p on p.id=r.project_id
      where r.id=${original} and r.project_id=${p.id} and r.account_id=${p.account_id}
        and r.forge_repo_id=p.forge_repo_id and r.repo_url=p.repo_url and r.git_provider=p.git_provider
        and ((r.webhook_id=p.webhook_id and r.webhook_installed_generation is not null
          and r.webhook_credential_witness is not null and r.webhook_callback_url is not null)
        or exists (select from project_hook_cleanups c where c.remote_id=r.id and c.hook_id=p.webhook_id
          and c.installed_generation is not null and c.deletion_request_id is not null and c.completed_at is not null))`);
    if (!proof.rows.length) return true;
  }
  return false;
}

export const cleanup = createRemoteHookCleanup({
  dispatch: remoteHookDispatch,
  admission: {
    async hasPending(tx, ref) {
      return (
        (await remoteHookDelivery.hasPending(tx, ref)) ||
        (await hasPendingForgeRepositoryFacts(tx, ref))
      );
    },
    async cancelForDeletion(tx, ref) {
      await cancelStagedForgeRepositoryFactsForDeletion(tx, ref);
      await remoteHookDelivery.cancelForDeletion(tx, ref);
    },
  },
});
export const registration = createRemoteHookRegistration(remoteHookDispatch, cleanup);

export async function pendingRemoteDependencies(
  tx: Tx,
  accountId: string,
  ids: readonly string[],
  pending: (tx: Tx, ref: RemoteRef) => Promise<boolean>,
) {
  if (!ids.length) return false;
  const rows = await tx
    .select()
    .from(remotes)
    .where(and(eq(remotes.accountId, accountId), inArray(remotes.projectId, [...ids])))
    .orderBy(remotes.id)
    .for("no key update");
  for (const row of rows) {
    if (
      (await pending(tx, { accountId, projectId: row.projectId, remoteId: row.id })) ||
      (await remoteWorkBlockers(tx, row)).length
    )
      return true;
  }
  return false;
}
