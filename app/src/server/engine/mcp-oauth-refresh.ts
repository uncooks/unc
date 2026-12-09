import { gateMcpRefresh } from "./mcp-refresh-failure";
import {
  externalFailureReport,
  recordExternalFailure,
  clearExternalFailureCause,
  externalCauseBlockedSql,
  externalBlockedWorkSql,
  ExternalAdmissionSupersededError,
  type ExternalAdmission,
} from "@/server/external-failure";
import { and, eq, getColumns, isNull, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  accountIntegrationProjects,
  accountIntegrations,
  integrationOauthTokens,
  projects,
  runtimes,
} from "@/server/db/schema";
import type { AppDbOrTx, SessionAuthority } from "@/server/runtime/session-authority";
import { newWireCommandId, wireCommandId, type WireCommandId } from "@/server/runtime/command-id";
import { authorityForRuntime, readyRuntimeSessions } from "@/server/runtime/connection";
import { sendRuntimeCommand, CommandAckRejectedError } from "@/server/runtime/commands";
import { mcpOAuthRefreshResultSchema, type McpOAuthRefreshResult } from "@/server/runtime/protocol";
import { getEnvelope, putSealedSecret, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { mcpSecretBinding } from "@/lib/sealed-secret";
import { requireSecretBinding } from "@/server/kbs/bindings";
import { isRuntimeRequiredError } from "@/server/git/runtime-required";
import {
  accountScopedConnectedRuntimes,
  selectRuntimeForProviderOp,
} from "@/server/engine/runtime-pinning";
import { onMcpCredentialsChanged } from "@/server/mcp/live-config";

export interface McpRefreshTarget {
  integrationId: string;
  projectId: string;
  /** A stale signal can refresh only the token revision it observed. */
  credentialRevision?: number;
  /** A scanner can replay only its observed command. */
  leaseId?: string;
}

type Integration = typeof accountIntegrations.$inferSelect;
interface RefreshFence {
  integration: Integration;
  projectId: string;
}

/** Lock installation before project and grant, matching integration mutations. */
async function lockRefreshFence(
  db: AppDbOrTx,
  target: McpRefreshTarget,
  snapshot?: Integration,
): Promise<RefreshFence | null> {
  const [integration] = await db
    .select()
    .from(accountIntegrations)
    .where(
      and(
        eq(accountIntegrations.id, target.integrationId),
        eq(accountIntegrations.provider, "mcp"),
        eq(accountIntegrations.authType, "oauth"),
        isNull(accountIntegrations.disabledAt),
        isNull(accountIntegrations.healthError),
        snapshot ? eq(accountIntegrations.accountId, snapshot.accountId) : undefined,
        snapshot
          ? eq(accountIntegrations.lifecycleRevision, snapshot.lifecycleRevision)
          : undefined,
        snapshot ? eq(accountIntegrations.accessRevision, snapshot.accessRevision) : undefined,
      ),
    )
    .limit(1)
    .for("update");
  if (!integration?.url) return null;
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, target.projectId), eq(projects.accountId, integration.accountId)))
    .limit(1)
    .for("share");
  if (!project) return null;
  if (integration.accessMode === "selected_projects") {
    const [grant] = await db
      .select({ id: accountIntegrationProjects.projectId })
      .from(accountIntegrationProjects)
      .where(
        and(
          eq(accountIntegrationProjects.accountId, integration.accountId),
          eq(accountIntegrationProjects.accountIntegrationId, integration.id),
          eq(accountIntegrationProjects.projectId, project.id),
        ),
      )
      .limit(1)
      .for("share");
    if (!grant) return null;
  }
  return { integration, projectId: project.id };
}

async function selectRefreshRuntime(
  db: AppDb,
  accountId: string,
  recordedRuntimeId: string | null,
): Promise<{ runtimeId: string; authority: SessionAuthority } | null> {
  let candidates: (typeof runtimes.$inferSelect)[];
  try {
    candidates = recordedRuntimeId
      ? await accountScopedConnectedRuntimes(db, accountId)
      : [await selectRuntimeForProviderOp(db, { accountId })];
  } catch (error) {
    if (error instanceof Error && isRuntimeRequiredError(error)) return null;
    throw error;
  }
  // A replay must reach the runtime holding the command's result cache.
  for (const runtime of candidates) {
    if (recordedRuntimeId !== null && runtime.id !== recordedRuntimeId) continue;
    const ready = readyRuntimeSessions().find(
      (session) =>
        session.runtimeId === runtime.id &&
        session.connectionId === runtime.activeConnectionId &&
        session.activeConnectionSeq === runtime.activeConnectionSeq,
    );
    const authority = ready ? authorityForRuntime(runtime.id) : null;
    if (authority) return { runtimeId: runtime.id, authority };
  }
  return null;
}

/** Retry qualifiers preserve the episode start while naming each completed attempt separately. */
function nextTransientAttempt(commandId: WireCommandId) {
  const [base, kind, ordinal] = commandId.split(":");
  const previous = kind === "retry" ? Number(ordinal) : 0;
  if (!base || !Number.isSafeInteger(previous) || previous < 0)
    throw new Error("Invalid MCP refresh retry identity");
  const attempt = previous + 1;
  return {
    refreshLeaseId: wireCommandId(base, "retry", String(attempt)),
    refreshLeaseUntil: new Date(Date.now() + Math.min(5000 * 2 ** Math.min(previous, 6), 300_000)),
  };
}

/** Claim, perform runtime I/O, then commit envelopes under the original fences. */
export async function refreshMcpOAuth(db: AppDb, target: McpRefreshTarget): Promise<boolean> {
  const [prior] = await db
    .select({
      ...getColumns(integrationOauthTokens),
      externalSuppressed: sql<boolean>`${externalCauseBlockedSql({
        accountId: sql`${integrationOauthTokens.accountId}`,
        system: "mcp",
        scopeKey: sql`'integration:' || ${integrationOauthTokens.accountIntegrationId}`,
        credentialKey: sql`'mcp:' || ${integrationOauthTokens.accountIntegrationId}`,
        workKind: "mcp_oauth_refresh:McpOAuthRefresh",
      })} OR ${externalBlockedWorkSql("integration_oauth_tokens", sql`${integrationOauthTokens.id}`)}`,
    })
    .from(integrationOauthTokens)
    .where(
      and(
        eq(integrationOauthTokens.accountIntegrationId, target.integrationId),
        eq(integrationOauthTokens.provider, "mcp"),
      ),
    )
    .limit(1);
  if (
    prior?.needsReauthAt !== null ||
    (target.leaseId !== undefined && prior.refreshLeaseId !== target.leaseId) ||
    (target.credentialRevision !== undefined &&
      prior.credentialRevision !== target.credentialRevision)
  )
    return false;
  if (prior.refreshLeaseUntil && prior.refreshLeaseUntil > new Date()) return false;
  if (prior.externalSuppressed) {
    await gateMcpRefresh(db, prior.accountId, target.integrationId, prior.id, undefined, {
      slow: {
        lockOwner: async (tx) => {
          if (!(await lockRefreshFence(tx, target)))
            throw new ExternalAdmissionSupersededError("owner");
          const [owned] = await tx
            .select()
            .from(integrationOauthTokens)
            .where(
              and(
                eq(integrationOauthTokens.id, prior.id),
                eq(integrationOauthTokens.credentialRevision, prior.credentialRevision),
              ),
            )
            .for("update");
          if (!owned) throw new ExternalAdmissionSupersededError("credential");
        },
      },
    });
    return false;
  }
  const replayRuntimeId = prior.refreshLeaseId ? prior.refreshRuntimeId : null;
  const selected = await selectRefreshRuntime(db, prior.accountId, replayRuntimeId);
  if (!selected) return false;
  const { runtimeId, authority } = selected;
  const claim = await db.transaction(async (tx) => {
    const fence = await lockRefreshFence(tx, target);
    if (!fence) return null;
    const [token] = await tx
      .select({
        ...getColumns(integrationOauthTokens),
        updatedAtCas: sql<string>`${integrationOauthTokens.updatedAt}::text`,
      })
      .from(integrationOauthTokens)
      .where(
        and(
          eq(integrationOauthTokens.accountIntegrationId, target.integrationId),
          eq(integrationOauthTokens.accountId, fence.integration.accountId),
          eq(integrationOauthTokens.provider, "mcp"),
        ),
      )
      .limit(1)
      .for("update");
    const now = new Date();
    if (
      token?.needsReauthAt !== null ||
      (target.leaseId !== undefined && token.refreshLeaseId !== target.leaseId) ||
      token.credentialRevision !== prior.credentialRevision ||
      (token.refreshLeaseUntil && token.refreshLeaseUntil > now)
    )
      return null;
    if (token.refreshLeaseId && token.refreshRuntimeId !== runtimeId) return null;
    const refreshToken = await getEnvelope(tx, {
      scope: "account",
      scopeId: target.integrationId,
      name: SECRET_NAMES.mcpOauthRefreshToken,
    });
    if (!refreshToken) return null;
    requireSecretBinding(
      refreshToken,
      mcpSecretBinding("mcp-oauth-refresh", fence.integration.url ?? ""),
    );
    const commandId: WireCommandId = token.refreshLeaseId
      ? wireCommandId(token.refreshLeaseId)
      : newWireCommandId();
    await tx
      .update(integrationOauthTokens)
      .set({
        refreshLeaseId: commandId,
        refreshLeaseUntil: new Date(now.getTime() + 90_000),
        refreshRuntimeId: runtimeId,
      })
      .where(eq(integrationOauthTokens.id, token.id));
    return { ...fence, token, refreshToken, commandId };
  });
  if (!claim) return false;
  let admission: ExternalAdmission;
  try {
    admission = await gateMcpRefresh(
      db,
      prior.accountId,
      target.integrationId,
      prior.id,
      undefined,
      {
        ownerPredicate: sql<boolean>`EXISTS (SELECT 1 FROM ${integrationOauthTokens} WHERE
      ${integrationOauthTokens.id} = ${claim.token.id}
      AND ${integrationOauthTokens.refreshLeaseId} = ${claim.commandId}
      AND ${integrationOauthTokens.refreshRuntimeId} = ${runtimeId}
      AND ${integrationOauthTokens.credentialRevision} = ${claim.token.credentialRevision}
      AND ${integrationOauthTokens.updatedAt} = ${claim.token.updatedAtCas}::timestamptz
      AND ${integrationOauthTokens.needsReauthAt} IS NULL
      AND ${integrationOauthTokens.refreshLeaseUntil} > statement_timestamp())
      AND EXISTS (SELECT 1 FROM ${accountIntegrations} WHERE
        ${accountIntegrations.id} = ${claim.integration.id}
        AND ${accountIntegrations.lifecycleRevision} = ${claim.integration.lifecycleRevision}
        AND ${accountIntegrations.accessRevision} = ${claim.integration.accessRevision}
        AND ${accountIntegrations.disabledAt} IS NULL AND ${accountIntegrations.healthError} IS NULL)`,
        slow: {
          lockOwner: async (tx) => {
            if (!(await lockRefreshFence(tx, target, claim.integration)))
              throw new ExternalAdmissionSupersededError("owner");
            const [owned] = await tx
              .select()
              .from(integrationOauthTokens)
              .where(
                and(
                  eq(integrationOauthTokens.id, claim.token.id),
                  eq(integrationOauthTokens.refreshLeaseId, claim.commandId),
                  eq(integrationOauthTokens.credentialRevision, claim.token.credentialRevision),
                  sql`${integrationOauthTokens.updatedAt} = ${claim.token.updatedAtCas}::timestamptz`,
                ),
              )
              .for("update");
            if (!owned) throw new ExternalAdmissionSupersededError("credential");
          },
        },
      },
    );
  } catch (error) {
    if (error instanceof ExternalAdmissionSupersededError) return false;
    throw error;
  }
  if (admission.blocked || admission.pendingUnblock) return false;
  let result: McpOAuthRefreshResult;
  try {
    const ack = await sendRuntimeCommand(
      runtimeId,
      {
        type: "McpOAuthRefresh",
        integrationId: target.integrationId,
        serverUrl: claim.integration.url ?? "",
        clientId: claim.integration.oauthClientId ?? "",
        refreshToken: claim.refreshToken,
      },
      45_000,
      authority,
      claim.commandId,
    );
    result = mcpOAuthRefreshResultSchema.parse(ack.result);
  } catch (error) {
    if (
      error instanceof CommandAckRejectedError &&
      error.errorCode === "redaction_capacity_exceeded"
    )
      result = {
        ok: false,
        error: {
          class: "redaction_capacity_exceeded",
          message: "runtime redaction registry is full",
        },
      };
    else {
      await db.transaction(async (tx) => {
        if (!(await lockRefreshFence(tx, target, claim.integration))) return;
        const [owned] = await tx
          .select()
          .from(integrationOauthTokens)
          .where(
            and(
              eq(integrationOauthTokens.id, claim.token.id),
              eq(integrationOauthTokens.refreshLeaseId, claim.commandId),
              eq(integrationOauthTokens.credentialRevision, claim.token.credentialRevision),
              sql`${integrationOauthTokens.updatedAt} = ${claim.token.updatedAtCas}::timestamptz`,
            ),
          )
          .for("update");
        if (owned)
          await recordExternalFailure(
            tx,
            externalFailureReport(
              admission,
              error instanceof Error ? error : { errorClass: "transient" },
            ),
            { firstFailedAt: admission.firstFailedAt },
          );
      });
      // Preserve the command id after an uncertain delivery for replay on the same runtime.
      return false;
    }
  }
  const changed = await db.transaction(async (tx) => {
    if (!(await lockRefreshFence(tx, target, claim.integration))) return false;
    if (!result.ok || admission.observedFailure) {
      const [ownedToken] = await tx
        .select()
        .from(integrationOauthTokens)
        .where(
          and(
            eq(integrationOauthTokens.id, claim.token.id),
            eq(integrationOauthTokens.refreshLeaseId, claim.commandId),
            eq(integrationOauthTokens.credentialRevision, claim.token.credentialRevision),
            sql`${integrationOauthTokens.updatedAt} = ${claim.token.updatedAtCas}::timestamptz`,
          ),
        )
        .for("update");
      if (!ownedToken) return false;
    }
    const cause = result.ok
      ? null
      : await recordExternalFailure(tx, externalFailureReport(admission, result.error), {
          firstFailedAt: admission.firstFailedAt,
          owner: { workKind: "integration_oauth_tokens", workId: prior.id },
        });
    if (result.ok && admission.observedFailure) await clearExternalFailureCause(tx, admission);
    if (result.ok) {
      requireSecretBinding(
        result.value.accessToken,
        mcpSecretBinding("mcp-oauth-access", claim.integration.url ?? ""),
      );
      if (result.value.refreshToken)
        requireSecretBinding(
          result.value.refreshToken,
          mcpSecretBinding("mcp-oauth-refresh", claim.integration.url ?? ""),
        );
    }
    const retry = nextTransientAttempt(claim.commandId);
    if (cause?.firstFailedAt)
      retry.refreshLeaseUntil = new Date(
        Math.min(retry.refreshLeaseUntil.getTime(), cause.firstFailedAt.getTime() + 86400000),
      );
    const [written] = await tx
      .update(integrationOauthTokens)
      .set({
        ...(result.ok
          ? {
              expiresAt: result.value.expiresAt ? new Date(result.value.expiresAt) : null,
              credentialRevision: sql`${integrationOauthTokens.credentialRevision} + 1`,
              needsReauthAt: null,
              updatedAt: new Date(),
            }
          : result.error.class === "invalid_grant"
            ? { needsReauthAt: new Date(), updatedAt: new Date() }
            : {}),
        ...(!result.ok && !cause?.blockedAt && result.error.class === "transient"
          ? { ...retry, refreshRuntimeId: runtimeId }
          : { refreshLeaseId: null, refreshLeaseUntil: null, refreshRuntimeId: null }),
      })
      .where(
        and(
          eq(integrationOauthTokens.id, claim.token.id),
          eq(integrationOauthTokens.accountId, claim.integration.accountId),
          eq(integrationOauthTokens.refreshLeaseId, claim.commandId),
          eq(integrationOauthTokens.refreshRuntimeId, runtimeId),
          eq(integrationOauthTokens.credentialRevision, claim.token.credentialRevision),
          sql`${integrationOauthTokens.updatedAt} = ${claim.token.updatedAtCas}::timestamptz`,
          isNull(integrationOauthTokens.needsReauthAt),
        ),
      )
      .returning({ id: integrationOauthTokens.id });
    if (!written) return false;
    if (!result.ok && result.error.class === "redaction_capacity_exceeded")
      await tx
        .update(accountIntegrations)
        .set({ healthError: "runtime redaction registry is full" })
        .where(eq(accountIntegrations.id, target.integrationId));
    if (!result.ok) return result.error.class === "invalid_grant";
    await putSealedSecret(
      tx,
      {
        accountId: claim.integration.accountId,
        scope: "account",
        scopeId: target.integrationId,
        name: SECRET_NAMES.mcpOauthAccessToken,
        envelope: result.value.accessToken,
        last4: null,
      },
      { allowRetiringKey: true },
    );
    if (result.value.refreshToken)
      await putSealedSecret(
        tx,
        {
          accountId: claim.integration.accountId,
          scope: "account",
          scopeId: target.integrationId,
          name: SECRET_NAMES.mcpOauthRefreshToken,
          envelope: result.value.refreshToken,
          last4: null,
        },
        { allowRetiringKey: true },
      );
    return true;
  });
  if (changed) await onMcpCredentialsChanged(db, target.integrationId);
  return changed && result.ok;
}
