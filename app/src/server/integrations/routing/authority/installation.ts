import { installationProviderForRouting } from "@/lib/integration-provider";
import { and, asc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import {
  accountIntegrations,
  accountIntegrationProjects,
  projects,
  projectIntegrations,
  type IntegrationProvider,
} from "@/server/db/schema";
import {
  selectProviderIntegrationStorage,
  verifiedProviderHealthPredicate,
} from "@/server/integrations/slack/storage-projection";
import { hasSlackBindingSettings } from "@/server/integrations/slack/provider-storage";
import { lockProviderSystemBindingContext } from "@/server/integrations/access";
import type { Tx } from "@/server/task-state/tx";
import type {
  AuthorityKindSpec,
  DestinationAuthorityInput,
  DestinationAuthorityCheck,
} from "../registry";

const configSchema = z.object({ connectionId: z.string().min(1) }).strict();
const frozenSchema = z.object({
  accountIntegrationId: z.string(),
  lifecycleRevision: z.number().int(),
  accessRevision: z.number().int(),
});

function supported(provider: IntegrationProvider): boolean {
  return provider === "slack" || provider === "mcp" || provider === "github_app";
}
async function connection(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(accountIntegrations)
    .where(eq(accountIntegrations.id, id))
    .limit(1);
  return row;
}
async function connectionIsAdmissible(tx: Tx, id: string, accountId: string): Promise<boolean> {
  const [healthy] = await selectProviderIntegrationStorage(tx)
    .where(
      and(
        eq(accountIntegrations.id, id),
        eq(accountIntegrations.accountId, accountId),
        isNull(accountIntegrations.disabledAt),
        verifiedProviderHealthPredicate(),
      ),
    )
    .limit(1);
  return Boolean(healthy);
}
async function lockDestination(
  tx: Tx,
  input: DestinationAuthorityInput,
): Promise<DestinationAuthorityCheck> {
  const frozen = frozenSchema.safeParse(input.frozen);
  if (!frozen.success) return { refused: "destination_access_revoked" };
  const row = await connection(tx, frozen.data.accountIntegrationId);
  if (!row || row.accountId !== input.accountId) return { refused: "destination_access_revoked" };
  if (!supported(row.provider)) return { refused: "unsupported_provider" };
  const resolve = async () => {
    const current = await connection(tx, row.id);
    const [binding] = await tx
      .select()
      .from(projectIntegrations)
      .where(
        and(
          eq(projectIntegrations.accountIntegrationId, row.id),
          eq(projectIntegrations.accountId, input.accountId),
          eq(projectIntegrations.projectId, input.projectId),
          isNull(projectIntegrations.disabledAt),
        ),
      )
      .limit(1);
    return current && binding ? { current, binding } : null;
  };
  const first = await resolve();
  if (!first) return { refused: "destination_access_revoked" };
  const locked = await lockProviderSystemBindingContext(tx, {
    accountIntegrationId: row.id,
    bindingId: first.binding.id,
    projectId: input.projectId,
    provider: row.provider,
    lifecycleRevision: frozen.data.lifecycleRevision,
    accessRevision: frozen.data.accessRevision,
    bindingRevision: first.binding.bindingRevision,
  });
  if (locked) return { ok: true };
  const refreshed = await resolve();
  if (!refreshed) return { refused: "destination_access_revoked" };
  const retry = await lockProviderSystemBindingContext(tx, {
    accountIntegrationId: row.id,
    bindingId: refreshed.binding.id,
    projectId: input.projectId,
    provider: row.provider,
    lifecycleRevision: refreshed.current.lifecycleRevision,
    accessRevision: refreshed.current.accessRevision,
    bindingRevision: refreshed.binding.bindingRevision,
  });
  return retry
    ? {
        ok: true,
        refreshedFrozen: {
          accountIntegrationId: retry.integration.id,
          lifecycleRevision: retry.integration.lifecycleRevision,
          accessRevision: retry.integration.accessRevision,
        },
      }
    : { refused: "destination_access_revoked" };
}

export const installationAuthority: AuthorityKindSpec = {
  kind: "installation",
  configSchema,
  async listConnections(db, input) {
    const candidates = await db
      .select({
        id: accountIntegrations.id,
        provider: accountIntegrations.provider,
        name: accountIntegrations.displayName,
        lifecycleRevision: accountIntegrations.lifecycleRevision,
        accessRevision: accountIntegrations.accessRevision,
      })
      .from(accountIntegrations)
      .innerJoin(
        projectIntegrations,
        and(
          eq(projectIntegrations.accountIntegrationId, accountIntegrations.id),
          eq(projectIntegrations.accountId, input.accountId),
          eq(projectIntegrations.projectId, input.projectId),
          isNull(projectIntegrations.disabledAt),
        ),
      )
      .where(
        and(
          eq(accountIntegrations.accountId, input.accountId),
          isNull(accountIntegrations.disabledAt),
        ),
      )
      .orderBy(asc(accountIntegrations.displayName), asc(accountIntegrations.id));
    const result = [];
    for (const row of candidates) {
      const access = await installationAuthority.checkDestinationAccess(db, {
        accessTarget: {
          kind: "installation",
          frozen: {
            accountIntegrationId: row.id,
            lifecycleRevision: row.lifecycleRevision,
            accessRevision: row.accessRevision,
          },
        },
        projectId: input.projectId,
        actor: { providerUserId: "connection-picker", machine: true, isBot: false },
      });
      if ("refused" in access) continue;
      result.push({
        key: row.id,
        label: row.name,
        provider: row.provider,
        authorityConfig: { connectionId: row.id },
      });
    }
    return result;
  },
  async admit(tx, { occurrence, accountId }) {
    const provider = installationProviderForRouting(occurrence.provider);
    if (!provider) return { refused: "unsupported_provider" };
    const row = await connection(tx, occurrence.connectionKey);
    if (!row || row.accountId !== accountId) return { refused: "connection_foreign_account" };
    if (!supported(row.provider) || row.provider !== provider)
      return { refused: "unsupported_provider" };
    if (!(await connectionIsAdmissible(tx, row.id, accountId)))
      return { refused: "connection_inactive" };
    return {
      frozen: {
        accountIntegrationId: row.id,
        lifecycleRevision: row.lifecycleRevision,
        accessRevision: row.accessRevision,
      },
    };
  },
  fenceIdentity: ({ frozen }) => frozenSchema.parse(frozen).accountIntegrationId,
  lockForDestination: lockDestination,
  async checkDestinationAccess(tx, { accessTarget, projectId }) {
    const frozen = frozenSchema.safeParse(accessTarget.frozen);
    if (accessTarget.kind !== "installation" || !frozen.success)
      return { refused: "destination_access_revoked" };
    const row = await connection(tx, frozen.data.accountIntegrationId);
    if (!row) return { refused: "destination_access_revoked" };
    if (!supported(row.provider)) return { refused: "unsupported_provider" };
    // Live authorization refreshes the frozen revisions against current local access.
    const [healthy] = await selectProviderIntegrationStorage(tx)
      .where(
        and(
          eq(accountIntegrations.id, row.id),
          isNull(accountIntegrations.disabledAt),
          verifiedProviderHealthPredicate(),
        ),
      )
      .limit(1);
    if (!healthy) return { refused: "destination_access_revoked" };
    const [binding] = await tx
      .select({ id: projectIntegrations.id })
      .from(projectIntegrations)
      .innerJoin(
        projects,
        and(eq(projects.id, projectIntegrations.projectId), eq(projects.accountId, row.accountId)),
      )
      .where(
        and(
          eq(projectIntegrations.accountIntegrationId, row.id),
          eq(projectIntegrations.accountId, row.accountId),
          eq(projectIntegrations.projectId, projectId),
          isNull(projectIntegrations.disabledAt),
        ),
      )
      .limit(1);
    if (!binding) return { refused: "destination_access_revoked" };
    if (row.provider === "slack" && !(await hasSlackBindingSettings(tx, binding.id, projectId)))
      return { refused: "destination_access_revoked" };
    if (row.accessMode === "selected_projects") {
      const [grant] = await tx
        .select({ projectId: accountIntegrationProjects.projectId })
        .from(accountIntegrationProjects)
        .where(
          and(
            eq(accountIntegrationProjects.accountIntegrationId, row.id),
            eq(accountIntegrationProjects.accountId, row.accountId),
            eq(accountIntegrationProjects.projectId, projectId),
          ),
        )
        .limit(1);
      if (!grant) return { refused: "destination_access_revoked" };
    }
    return { ok: true };
  },
  async validateSubscriptionConfig(tx, input) {
    const parsed = configSchema.safeParse(input.config);
    if (!parsed.success) return { refused: "invalid_authority_config" };
    const row = await connection(tx, parsed.data.connectionId);
    if (!row || row.accountId !== input.accountId) return { refused: "connection_foreign_account" };
    if (!supported(row.provider)) return { refused: "unsupported_provider" };
    if (row.provider !== installationProviderForRouting(input.provider))
      return { refused: "connection_provider_mismatch" };
    const result = await lockDestination(tx, {
      accountId: input.accountId,
      projectId: input.projectId,
      stage: input.stage,
      frozen: {
        accountIntegrationId: row.id,
        lifecycleRevision: row.lifecycleRevision,
        accessRevision: row.accessRevision,
      },
    });
    if ("refused" in result)
      return {
        refused: result.refused === "unsupported_provider" ? result.refused : "connection_unbound",
      };
    return { ok: true, normalized: parsed.data, connectionKey: row.id };
  },
  redactConfig: (config) => configSchema.parse(config),
  async testMatchAuthority(tx, input) {
    const parsed = configSchema.safeParse(input.config);
    if (!parsed.success) return { refused: "invalid_authority_config" };
    const row = await connection(tx, parsed.data.connectionId);
    if (!row || row.accountId !== input.accountId) return { refused: "connection_foreign_account" };
    if (!supported(row.provider)) return { refused: "unsupported_provider" };
    if (!(await connectionIsAdmissible(tx, row.id, input.accountId)))
      return { refused: "connection_inactive" };
    const accessTarget = {
      kind: "installation",
      frozen: {
        accountIntegrationId: row.id,
        lifecycleRevision: row.lifecycleRevision,
        accessRevision: row.accessRevision,
      },
    };
    const check = await installationAuthority.checkDestinationAccess(tx, {
      accessTarget,
      projectId: input.projectId,
      actor: { providerUserId: "preview", machine: true, isBot: false },
    });
    return "refused" in check
      ? { refused: "connection_unbound", accessTarget }
      : { ok: true, accessTarget };
  },
};
