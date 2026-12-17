import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import {
  projectGitRemotes as remotes,
  projects,
  projectHookCleanups as cleanups,
} from "@/server/db/schema";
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
import { legacyOriginId, legacyHookGeneration, matchesClone } from "./legacy-authority";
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
  const pointers = await tx
    .select()
    .from(projects)
    .where(
      and(
        inArray(projects.id, [...ids]),
        or(isNotNull(projects.webhookId), isNotNull(projects.webhookSecret)),
      ),
    );
  for (const p of pointers) {
    const owner = { accountId: p.accountId, projectId: p.id };
    const [remote] = await tx
      .select()
      .from(remotes)
      .where(
        and(
          eq(remotes.id, legacyOriginId(owner)),
          eq(remotes.projectId, p.id),
          eq(remotes.accountId, p.accountId),
        ),
      );
    if (
      !remote?.forgeRepoId ||
      !p.webhookId ||
      !p.repoUrl ||
      !p.gitProvider ||
      !matchesClone(remote, p.repoUrl, p.gitProvider) ||
      (p.forgeRepoId !== null && p.forgeRepoId !== remote.forgeRepoId)
    )
      return true;
    const forgeRepoId = remote.forgeRepoId,
      hookId = p.webhookId;
    const matches = (
      generation: string | null,
      callback: string | null,
      registrar: typeof remote.webhookCredentialWitness,
    ) =>
      !!callback &&
      !!registrar &&
      (registrar.kind === "git_pat"
        ? p.webhookIntegrationId === null
        : registrar.integrationId === p.webhookIntegrationId) &&
      generation === legacyHookGeneration(owner, forgeRepoId, hookId, callback);
    if (
      remote.webhookId === p.webhookId &&
      matches(
        remote.webhookInstalledGeneration,
        remote.webhookCallbackUrl,
        remote.webhookCredentialWitness,
      )
    )
      continue;
    const history = await tx
      .select()
      .from(cleanups)
      .where(
        and(
          eq(cleanups.accountId, p.accountId),
          eq(cleanups.remoteProjectId, p.id),
          eq(cleanups.remoteId, remote.id),
          eq(cleanups.provider, remote.gitProvider),
          eq(cleanups.repoUrl, remote.repoUrl),
          eq(cleanups.forgeRepoId, remote.forgeRepoId),
          eq(cleanups.hookId, p.webhookId),
          isNotNull(cleanups.completedAt),
          or(
            eq(cleanups.outcome, "deleted"),
            and(eq(cleanups.outcome, "manual_resolved"), isNotNull(cleanups.manualResolution)),
            and(eq(cleanups.outcome, "gave_up"), isNotNull(cleanups.deletionRequestId)),
          ),
        ),
      );
    if (
      !history.some((row) =>
        matches(row.installedGeneration, row.callbackUrl, row.credentialWitness),
      )
    )
      return true;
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
      await cancelStagedForgeRepositoryFactsForDeletion(tx, {
        ...ref,
        claimToken: ref.deletionClaim,
      });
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
      (await remoteWorkBlockers(tx, row, true)).length
    )
      return true;
  }
  return false;
}
