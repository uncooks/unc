import { externalFailureFromError } from "@/server/external-failure/cause";
import { slackExternalCall, SlackExternalAdmissionSuperseded } from "./external-work";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  accountIntegrations,
  projectIntegrations,
  slackInstallationSecrets,
  slackProjectBindingSettings,
  taskChannels,
  tasks,
} from "@/server/db/schema";
import {
  prepareHardDelete,
  settleHardDelete,
  HardDeleteCleanupPending,
} from "@/server/engine/hard-delete";
import { assertAccountDeletionAuthorityHeld } from "@/server/db/account-deletion-authority";
import { runProjectDeletionTransaction } from "@/server/artifacts/project-serial";
import {
  requestBindingChannelRebind,
  requestInstallationChannelRebind,
} from "../outbound/channel-rebind-demand";
import { appSecretFingerprints, decryptSlackBotToken } from "@/server/app-secrets";
import { mergeDueDemandForColumn } from "@/server/scheduler/retry-demand";
import {
  createSlackTeardownRevokeClient,
  asSlackAccountIntegration,
  type SlackClient,
  type SlackWorkspaceRow,
} from "./client";
import { cleanupErrorCode, isPermanentCleanupFailure } from "./canvas-mirror";
import {
  mergeSlackInstallation,
  lockSlackAccountIntegration,
  type SlackAccountIntegrationRuntime,
} from "./provider-storage";
import { SlackHousekeepingLeaseLostError } from "./due-work/housekeeping-lease";
import { closeTaskChannel } from "../outbound/channels";

export async function previewSlackProjectTeardown(
  db: AppDb,
  projectId: string,
): Promise<{
  hasSlackBindings: boolean;
  willRevokeAllTokens: false;
  keepsAccountIntegrationsConnected: true;
}> {
  const [binding] = await db
    .select({ id: projectIntegrations.id })
    .from(projectIntegrations)
    .innerJoin(
      slackProjectBindingSettings,
      eq(slackProjectBindingSettings.projectIntegrationId, projectIntegrations.id),
    )
    .where(eq(projectIntegrations.projectId, projectId))
    .limit(1);
  return {
    hasSlackBindings: binding !== undefined,
    willRevokeAllTokens: false,
    keepsAccountIntegrationsConnected: true,
  };
}

export interface SlackAccountDeletionRevocationResult {
  abandoned: { integrationId: string; code: string }[];
  shared: { integrationId: string }[];
}

/**
 * Claim every installation under the parent lock before revocation. Rotation
 * either commits first and this revokes the replacement token, or observes the
 * deletion lifecycle revision and refuses.
 */
export async function revokeSlackAccountInstallationsForDeletion(
  db: AppDb,
  accountId: string,
  opts: Readonly<{ forceAbandon?: boolean }> = {},
): Promise<SlackAccountDeletionRevocationResult> {
  const now = new Date();
  const prepared = await runProjectDeletionTransaction(() =>
    db.transaction(async (tx) => {
      const scope = { taskIds: [], projectIds: [], accountIds: [accountId] };
      // The account-scoped provider preparation takes installation UPDATE before journal
      // owners, closing historical lease publication atomically with the ready observation.
      await prepareHardDelete(tx, scope);
      const settled = await settleHardDelete(tx, scope);
      if (settled.status === "deferred") return settled;
      const account = await assertAccountDeletionAuthorityHeld(tx, accountId);
      if (account.deletionStartedAt === null)
        return { status: "deferred" as const, reason: "cleanup_unavailable" as const };
      const rows = await tx
        .select({ integration: accountIntegrations, secrets: slackInstallationSecrets })
        .from(accountIntegrations)
        .innerJoin(
          slackInstallationSecrets,
          eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
        )
        .where(
          and(
            eq(accountIntegrations.accountId, accountId),
            eq(accountIntegrations.provider, "slack"),
          ),
        )
        .orderBy(accountIntegrations.id)
        .for("update", { noWait: true });
      const result: SlackAccountIntegrationRuntime[] = [];
      for (const row of rows) {
        const [updated] = await tx
          .update(accountIntegrations)
          .set({
            disabledAt: row.integration.disabledAt ?? now,
            disabledReason: row.integration.disabledReason ?? "revoked",
            lifecycleRevision: sql`${accountIntegrations.lifecycleRevision} + 1`,
            accessRevision: sql`${accountIntegrations.accessRevision} + 1`,
            teardownPendingAt: now,
            teardownNextAttemptAt: mergeDueDemandForColumn(
              accountIntegrations.teardownNextAttemptAt,
              sql`${now}::timestamptz`,
            ),
            updatedAt: now,
          })
          .where(eq(accountIntegrations.id, row.integration.id))
          .returning();
        await requestInstallationChannelRebind(tx, row.integration.id, { disableAccess: true });
        if (updated) result.push(mergeSlackInstallation(updated, row.secrets));
      }
      return { status: "ready" as const, integrations: result };
    }),
  );
  // Deferred cleanup demand commits without disabling installations or revoking tokens.
  if (prepared.status === "deferred") throw new HardDeleteCleanupPending();
  const integrations = prepared.integrations;
  const excludeIntegrationIds = integrations.map((integration) => integration.id);
  const seenTokens = new Set<string>();
  const abandoned: { integrationId: string; code: string }[] = [];
  const shared: { integrationId: string }[] = [];
  for (const integration of integrations) {
    if (seenTokens.has(integration.botToken)) continue;
    seenTokens.add(integration.botToken);
    const outcome = await revokeSlackBindingToken(db, asSlackAccountIntegration(integration), {
      excludeIntegrationIds,
      forceAbandon: opts.forceAbandon,
    });
    if (outcome.kind === "abandoned") {
      abandoned.push({ integrationId: integration.id, code: outcome.code });
    } else if (outcome.kind === "skipped_shared") {
      shared.push({ integrationId: integration.id });
    }
  }
  return { abandoned, shared };
}

export async function previewSlackAccountTeardown(
  db: AppDb,
  accountId: string,
): Promise<{ hasSlackBindings: boolean; willRevokeAllTokens: boolean }> {
  const rows = await db
    .select({ integration: accountIntegrations, secrets: slackInstallationSecrets })
    .from(accountIntegrations)
    .innerJoin(
      slackInstallationSecrets,
      eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
    )
    .where(
      and(eq(accountIntegrations.accountId, accountId), eq(accountIntegrations.provider, "slack")),
    );
  if (rows.length === 0) return { hasSlackBindings: false, willRevokeAllTokens: true };
  const ids = rows.map((row) => row.integration.id);
  for (const row of rows) {
    const holders = await loadSlackTokenHolders(
      db,
      decryptSlackBotToken(row.integration.id, row.secrets.botToken),
    );
    if (isSlackTokenSharedWithLiveBinding(holders, ids)) {
      return { hasSlackBindings: true, willRevokeAllTokens: false };
    }
  }
  return { hasSlackBindings: true, willRevokeAllTokens: true };
}

export type SlackTokenRevocationOutcome =
  | { kind: "revoked" }
  /** Another still-enabled binding holds the identical token; left alone. */
  | { kind: "skipped_shared" }
  /** Owner forced past a transient revoke failure; the token is still live. */
  | { kind: "abandoned"; code: string };

/**
 * Thrown when a transient failure (network/rate-limit — the token is still
 * live) blocks revocation and the caller did not force past it. Distinct
 * from a permanent auth failure, which is NOT an error here — see
 * `revokeSlackBindingToken`'s doc comment.
 */
export class SlackTokenRevokeBlockedError extends Error {
  readonly code: string;

  constructor(integrationId: string, code: string, options?: ErrorOptions) {
    super(
      `slack-teardown: revoking the token for integration ${integrationId} failed transiently (${code})`,
      options,
    );
    this.name = "SlackTokenRevokeBlockedError";
    this.code = code;
  }
}

/** One installation's identity and liveness for token-sharing checks. */
export interface SlackTokenHolder {
  id: string;
  disabledAt: Date | null;
}

/**
 * Every binding currently configured with this exact bot token, across
 * every project and account — not just the caller's own scope. The single
 * query behind the token-sharing check, shared by `revokeSlackBindingToken`
 * and the project/account delete-preview reads that tell a confirmation
 * dialog whether a revoke will actually happen.
 */
export async function loadSlackTokenHolders(
  db: AppDb,
  botToken: string,
): Promise<SlackTokenHolder[]> {
  return db
    .select({ id: accountIntegrations.id, disabledAt: accountIntegrations.disabledAt })
    .from(slackInstallationSecrets)
    .innerJoin(
      accountIntegrations,
      eq(accountIntegrations.id, slackInstallationSecrets.accountIntegrationId),
    )
    .where(inArray(slackInstallationSecrets.botTokenFingerprint, appSecretFingerprints(botToken)));
}

/**
 * Pure — no DB access. True if some OTHER (non-excluded) holder of this
 * token is still enabled.
 *
 * **The single implementation of "is this token shared."** `project.ts`'s
 * and `account.ts`'s delete-preview queries call this with the SAME
 * `loadSlackTokenHolders` result to decide whether their confirmation
 * dialog may promise a revoke, so that fact has exactly one definition —
 * the actual skip decision below never drifts from what a dialog told the
 * admin beforehand.
 */
export function isSlackTokenSharedWithLiveBinding(
  holders: readonly SlackTokenHolder[],
  excludeIntegrationIds: readonly string[],
): boolean {
  return holders.some((row) => row.disabledAt == null && !excludeIntegrationIds.includes(row.id));
}

export async function revokeSlackBindingToken(
  db: AppDb,
  integration: SlackWorkspaceRow & {
    accessRevision: number;
    teardownRetryFirstFailedAt?: Date | null;
  },
  opts: {
    excludeIntegrationIds?: readonly string[];
    forceAbandon?: boolean;
    beforeAttempt?: () => Promise<void>;
    /**
     * Test seam — production callers always take the default. Never
     * `defaultSlackClientFactory`/`createEnvGatedSlackClient`: both refuse a
     * disabled binding, and this function exists to call the one disabled
     * binding is SUPPOSED to reach.
     */
    clientFactory?: (integration: SlackWorkspaceRow) => Pick<SlackClient, "authRevoke">;
  } = {},
): Promise<SlackTokenRevocationOutcome> {
  // Re-read installation liveness: a captured credential row does not prove
  // disable-before-revoke ordering or whether another live holder shares it.
  const holders = await loadSlackTokenHolders(db, integration.botToken);
  const self = holders.find((row) => row.id === integration.id);
  if (self?.disabledAt == null) {
    throw new Error(`revokeSlackBindingToken: integration ${integration.id} is not disabled yet`);
  }
  const excluded = [integration.id, ...(opts.excludeIntegrationIds ?? [])];
  if (isSlackTokenSharedWithLiveBinding(holders, excluded)) return { kind: "skipped_shared" };

  try {
    // Bypasses `assertSlackBindingEnabled` on purpose — see
    // `createSlackTeardownRevokeClient`'s doc comment. `integration.botToken`
    // never leaves this process boundary except in the one authorization
    // header `createSlackClient` sends Slack; nothing here logs it.
    const client = (opts.clientFactory ?? createSlackTeardownRevokeClient)(integration);
    await opts.beforeAttempt?.();
    await slackExternalCall(
      db,
      integration,
      "slack_housekeeping",
      "auth.revoke",
      () => client.authRevoke({}, { beforeAttempt: opts.beforeAttempt }),
      {
        workKind: "account_integrations",
        workId: integration.id,
        firstFailedAt: integration.teardownRetryFirstFailedAt,
      },
    );
    return { kind: "revoked" };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if (
      error instanceof SlackHousekeepingLeaseLostError ||
      error instanceof SlackExternalAdmissionSuperseded
    )
      throw error;
    if (isPermanentCleanupFailure(error)) return { kind: "revoked" };
    const code = cleanupErrorCode(error);
    if (opts.forceAbandon === true) return { kind: "abandoned", code };
    if (externalFailureFromError(error)) throw error;
    throw new SlackTokenRevokeBlockedError(integration.id, code, { cause: error });
  }
}
/** Disable project bindings and close their task channels before project data cascades. */
export async function drainSlackProjectBindingsForDeletion(
  db: AppDb,
  projectId: string,
  now = new Date(),
): Promise<void> {
  const bindings = await db
    .select()
    .from(projectIntegrations)
    .innerJoin(
      accountIntegrations,
      eq(accountIntegrations.id, projectIntegrations.accountIntegrationId),
    )
    .where(
      and(eq(projectIntegrations.projectId, projectId), eq(accountIntegrations.provider, "slack")),
    )
    .orderBy(projectIntegrations.id);
  for (const { project_integrations: snapshot } of bindings) {
    await db.transaction(async (tx) => {
      const installation = await lockSlackAccountIntegration(tx, snapshot.accountIntegrationId);
      if (!installation) return;
      const [binding] = await tx
        .select()
        .from(projectIntegrations)
        .where(eq(projectIntegrations.id, snapshot.id))
        .for("update");
      if (!binding) return;
      await tx
        .update(projectIntegrations)
        .set({
          disabledAt: binding.disabledAt ?? now,
          disabledReason: binding.disabledReason ?? "project_deleted",
          bindingRevision: sql`${projectIntegrations.bindingRevision} + 1`,
          teardownPendingAt: null,
          teardownNextAttemptAt: null,
          updatedAt: now,
        })
        .where(eq(projectIntegrations.id, binding.id));
      await requestBindingChannelRebind(tx, binding.id, { disableBinding: true });
      const channels = await tx
        .select({ channel: taskChannels })
        .from(taskChannels)
        .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
        .where(
          and(
            eq(tasks.projectId, projectId),
            eq(taskChannels.provider, "slack"),
            sql`${taskChannels.coordinates}->>'installationId' = ${installation.id}`,
            sql`${taskChannels.status} <> 'closed'`,
          ),
        )
        .orderBy(tasks.id, taskChannels.id);
      for (const { channel } of channels) await closeTaskChannel(tx, channel.id, "project_deleted");
    });
  }
}
