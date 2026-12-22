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
import type { RemoteRef } from "./remote-connection";

// An unbound journal retains its own custody. It cannot authorize cleanup of
// an attached remote's hook, and an outstanding lease still fences deletion.
export async function residualHookCustody(tx: Tx, ids: readonly string[], beforeTeardown = false) {
  if (!ids.length) return false;
  const pending = await tx.execute(sql`
    select id from project_webhook_registrations where project_id in ${ids} and remote_id is null
      and ((not ${beforeTeardown} and state <> 'retired') or provider_dispatch_lease_until > clock_timestamp())
    union all select id from project_hook_cleanups where project_id in ${ids} and remote_id is null
      and ((not ${beforeTeardown} and completed_at is null) or claim_until > clock_timestamp() or provider_dispatch_lease_until > clock_timestamp())
    limit 1`);
  return pending.rows.length > 0;
}

let lifecycle: ReturnType<typeof createRemoteLifecycle> | undefined;

export function remoteLifecycle() {
  return (lifecycle ??= createRemoteLifecycle());
}

function createRemoteLifecycle() {
  const cleanup = createRemoteHookCleanup({
    dispatch: remoteHookDispatch,
    admission: {
      async hasPending(tx, ref) {
        return (
          (await remoteHookDelivery.hasPending(tx, ref)) ||
          (await hasPendingForgeRepositoryFacts(tx, ref))
        );
      },
      async cancelForDeletion(tx, ref) {
        await cancelStagedForgeRepositoryFactsForDeletion(tx, {
          ...ref,
          claimToken: ref.deletionClaim,
        });
        await remoteHookDelivery.cancelForDeletion(tx, ref);
      },
    },
  });
  const registration = createRemoteHookRegistration(remoteHookDispatch, cleanup);
  return { cleanup, registration };
}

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
      (await remoteWorkBlockers(tx, row, true)).length
    )
      return true;
  }
  return false;
}
