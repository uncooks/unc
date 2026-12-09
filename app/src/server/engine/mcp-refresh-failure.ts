import { registerExternalWorkKind } from "@/server/external-failure/registry";
import { and, eq, inArray } from "drizzle-orm";
import {
  accountIntegrations,
  integrationOauthTokens,
  externalFailureCauses,
} from "@/server/db/schema";
import {
  externalCauseGate,
  lockOwnersSkipLocked,
  markUnblockPending,
  linkBlockedWork,
  type ExternalCauseKey,
  type ExternalGateOptions,
  type BlockedExternalWork,
} from "@/server/external-failure";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
export function mcpRefreshFailureKey(accountId: string, integrationId: string): ExternalCauseKey {
  return {
    accountId,
    system: "mcp",
    scopeKey: `integration:${integrationId}`,
    credentialKey: `mcp:${integrationId}`,
    workKind: "mcp_oauth_refresh:McpOAuthRefresh",
  };
}
async function lockOwners(tx: AppDbOrTx, links: readonly BlockedExternalWork[]) {
  const own = links.filter((link) => link.workKind === "integration_oauth_tokens");
  const ids = own.map((link) => link.workId);
  if (!ids.length) return { locked: [], skipped: own };
  const rows = await tx
    .select()
    .from(integrationOauthTokens)
    .where(inArray(integrationOauthTokens.id, ids));
  const parents = await lockOwnersSkipLocked(
    tx,
    accountIntegrations,
    rows.map((row) => row.accountIntegrationId),
  );
  const admitted = rows.filter(
    (row) => row.accountIntegrationId && parents.locked.includes(row.accountIntegrationId),
  );
  const locked = await lockOwnersSkipLocked(
    tx,
    integrationOauthTokens,
    admitted.map((row) => row.id),
  );
  return {
    locked: own.filter(
      (link) => locked.locked.includes(link.workId) || !rows.some((row) => row.id === link.workId),
    ),
    skipped: own.filter(
      (link) => rows.some((row) => row.id === link.workId) && !locked.locked.includes(link.workId),
    ),
  };
}
registerExternalWorkKind("mcp_oauth_refresh", {
  lockUnblockOwners: lockOwners,
  settleOutstanding: async (tx, cause) => {
    const rows = await tx
      .select()
      .from(integrationOauthTokens)
      .where(
        and(
          eq(integrationOauthTokens.accountIntegrationId, cause.scopeKey.slice(12)),
          eq(integrationOauthTokens.provider, "mcp"),
        ),
      );
    const links: BlockedExternalWork[] = rows.map((row) => ({
      causeId: cause.id,
      workKind: "integration_oauth_tokens",
      workId: row.id,
      taskId: null,
      projectId: null,
      blockedAt: new Date(),
      unblockPendingAt: null,
      unblockEpisode: null,
    }));
    for (const link of links) await linkBlockedWork(tx, cause.id, link, link.blockedAt);
    const owners = await lockOwners(tx, links);
    for (const row of rows)
      if (
        owners.locked.some((link) => link.workId === row.id) &&
        (!row.refreshLeaseUntil || row.refreshLeaseUntil <= new Date())
      )
        await tx
          .update(integrationOauthTokens)
          .set({
            refreshLeaseId: null,
            refreshLeaseUntil: null,
            refreshRuntimeId: null,
            needsReauthAt: new Date(),
          })
          .where(eq(integrationOauthTokens.id, row.id));
  },
  unblock: async (tx, links) => {
    const owners = await lockOwners(tx, links);
    await markUnblockPending(tx, owners.skipped);
    for (const link of owners.locked) {
      const [cause] = await tx
        .select()
        .from(externalFailureCauses)
        .where(eq(externalFailureCauses.id, link.causeId));
      if (!cause) continue;
      await tx
        .update(integrationOauthTokens)
        .set({
          ...(cause.errorClass === "invalid_grant" ? {} : { needsReauthAt: null }),
          refreshLeaseId: null,
          refreshLeaseUntil: null,
          refreshRuntimeId: null,
        })
        .where(eq(integrationOauthTokens.id, link.workId));
    }
  },
});
export function gateMcpRefresh(
  db: AppDbOrTx,
  accountId: string,
  integrationId: string,
  id: string,
  now?: Date,
  options: ExternalGateOptions = {},
) {
  return externalCauseGate(db, mcpRefreshFailureKey(accountId, integrationId), {
    now,
    integrationId,
    owner: { workKind: "integration_oauth_tokens", workId: id },
    ...options,
  });
}
