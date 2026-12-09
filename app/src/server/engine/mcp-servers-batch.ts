import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { canonicalSecretUrl } from "@/lib/sealed-secret";
import type { AppDb } from "@/server/db/client";
import {
  accountIntegrationProjects,
  accountIntegrations,
  integrationOauthTokens,
  projects,
} from "@/server/db/schema";
import { listEnvelopesByScopeIds, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { buildStdioMcpServerEntry } from "@/server/engine/mcp-server-entry";
import type { McpServerEntry, McpAuth } from "@/server/runtime/protocol";

/** MCP-only equivalent of the project/account/access/health fences in integration access. */
function accessibleMcpConfigurations(db: AppDb, projectIds: string[]) {
  return db
    .select({
      projectId: projects.id,
      integration: accountIntegrations,
      token: integrationOauthTokens,
    })
    .from(projects)
    .innerJoin(accountIntegrations, eq(accountIntegrations.accountId, projects.accountId))
    .leftJoin(
      accountIntegrationProjects,
      and(
        eq(accountIntegrationProjects.accountId, projects.accountId),
        eq(accountIntegrationProjects.accountIntegrationId, accountIntegrations.id),
        eq(accountIntegrationProjects.projectId, projects.id),
      ),
    )
    .leftJoin(
      integrationOauthTokens,
      and(
        eq(integrationOauthTokens.accountIntegrationId, accountIntegrations.id),
        eq(integrationOauthTokens.accountId, accountIntegrations.accountId),
        eq(integrationOauthTokens.provider, "mcp"),
        isNull(integrationOauthTokens.needsReauthAt),
      ),
    )
    .where(
      and(
        inArray(projects.id, projectIds),
        eq(accountIntegrations.provider, "mcp"),
        isNull(accountIntegrations.disabledAt),
        isNull(accountIntegrations.healthError),
        or(
          eq(accountIntegrations.accessMode, "all_projects"),
          and(
            eq(accountIntegrations.accessMode, "selected_projects"),
            sql`${accountIntegrationProjects.projectId} IS NOT NULL`,
          ),
        ),
        sql`NOT EXISTS (SELECT 1 FROM integration_oauth_tokens oauth
        WHERE oauth.account_integration_id = ${accountIntegrations.id}
          AND oauth.needs_reauth_at IS NOT NULL
          AND ${accountIntegrations.authType} = 'oauth')`,
      ),
    );
}

/** Build once per execution project, deduplicating credential I/O across the whole batch. */
export async function buildProjectMcpServersBatch(
  db: AppDb,
  projectIds: string[],
): Promise<Map<string, Record<string, McpServerEntry>>> {
  const sets = new Map<string, Record<string, McpServerEntry>>();
  if (projectIds.length === 0) return sets;
  const before = await accessibleMcpConfigurations(db, projectIds);
  const envelopes = await listEnvelopesByScopeIds(db, "account", [
    ...new Set(before.map(({ integration }) => integration.id)),
  ]);
  // Re-read all authorization and OAuth revisions after the sealed-secret read.
  const after = await accessibleMcpConfigurations(db, projectIds);
  const current = new Map(after.map((row) => [`${row.projectId}:${row.integration.id}`, row]));
  for (const { projectId, integration, token } of before) {
    if (!integration.alias || integration.alias === "unc") continue;
    const checked = current.get(`${projectId}:${integration.id}`);
    if (
      !checked ||
      checked.integration.lifecycleRevision !== integration.lifecycleRevision ||
      checked.integration.accessRevision !== integration.accessRevision
    )
      continue;
    if (integration.mcpTransport === "stdio") {
      sets.set(projectId, {
        ...(sets.get(projectId) ?? {}),
        [integration.alias]: buildStdioMcpServerEntry(
          integration,
          envelopes.get(integration.id) ?? {},
        ),
      });
      continue;
    }
    if (!integration.url) continue;
    const auth: McpAuth = {};
    if (integration.authType === "oauth") {
      if (!token || checked.token?.credentialRevision !== token.credentialRevision) continue;
      auth.oauthExpiresAt = token.expiresAt?.toISOString() ?? null;
      auth.credentialRevision = token.credentialRevision;
    }
    const secrets = envelopes.get(integration.id) ?? {};
    const headers = Object.fromEntries(
      Object.entries(secrets).flatMap(([name, value]) =>
        name.startsWith(SECRET_NAMES.mcpHeaderPrefix)
          ? [[name.slice(SECRET_NAMES.mcpHeaderPrefix.length), value]]
          : [],
      ),
    );
    if (Object.keys(headers).length > 0) auth.headers = headers;
    if (integration.authType === "bearer") auth.bearer = secrets[SECRET_NAMES.mcpBearerToken];
    if (integration.authType === "oauth")
      auth.oauthAccess = secrets[SECRET_NAMES.mcpOauthAccessToken];
    const servers = sets.get(projectId) ?? {};
    sets.set(projectId, {
      ...servers,
      [integration.alias]: {
        integrationId: integration.id,
        url: canonicalSecretUrl(integration.url),
        ...(Object.keys(auth).length > 0 ? { auth } : {}),
      },
    });
  }
  return sets;
}
