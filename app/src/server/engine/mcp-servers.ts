import type { Tx } from "@/server/task-state/tx";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { withReadConnection } from "@/server/db/read-connection";
import { canonicalSecretUrl, sealedEnvelopeSchema } from "@/lib/sealed-secret";
import { listEnvelopes, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  integrationOauthTokens,
  projects,
  tasks,
  secrets,
  accountIntegrationProjects,
  accountIntegrations,
  runtimes,
} from "@/server/db/schema";
import { agentScopeProjectId } from "@/server/engine/agent-scope";
import { resolveMemoryReadProject } from "@/server/engine/memory/read-scope";
import {
  listAccessibleIntegrations,
  resolveAccessibleIntegration,
} from "@/server/integrations/access";
import {
  buildStdioMcpServerEntry,
  isStdioMcpServerEntry,
  filterMcpServersForCapabilities,
} from "@/server/engine/mcp-server-entry";
import type { McpServerEntry, McpAuth } from "@/server/runtime/protocol";
import { nextMcpConfigRevision } from "@/server/runtime/mcp-config-revision";
import { refreshMcpOAuth } from "@/server/engine/mcp-oauth-refresh";

export type AgentMcpServer = McpServerEntry & { alias: string; id: string };

/** The execution snapshot selects one project's MCP set. */
export async function resolveAgentMcpProjectId(db: AppDb, agentId: number): Promise<string | null> {
  const [row] = await db
    .select({
      executionRepo: agents.executionRepo,
      hostProjectId: tasks.projectId,
      accountId: projects.accountId,
      hostAvailable: projectAccessSql(projects.id),
    })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(agents.id, agentId))
    .limit(1);
  if (!row) return null;
  const scopeProjectId = agentScopeProjectId(row.executionRepo);
  if (scopeProjectId === null) return row.hostProjectId;
  if (scopeProjectId === row.hostProjectId) return row.hostAvailable ? row.hostProjectId : null;
  try {
    await resolveMemoryReadProject(db, {
      hostProjectId: row.hostProjectId,
      accountId: row.accountId,
      projectedProjectId: scopeProjectId,
    });
    return scopeProjectId;
  } catch {
    return null;
  }
}

/** Read sealed credentials, then check that integration authority still matches. */
async function loadAgentMcpServerEntries(db: AppDb, agentId: number): Promise<AgentMcpServer[]> {
  const projectId = await resolveAgentMcpProjectId(db, agentId);
  if (!projectId) return [];
  const integrations = await listAccessibleIntegrations(db, { projectId, provider: "mcp" });
  const servers: AgentMcpServer[] = [];
  for (const integration of integrations) {
    if (!integration.alias || integration.alias === "unc") continue;
    if (integration.mcpTransport === "stdio") {
      const entry = buildStdioMcpServerEntry(
        integration,
        await listEnvelopes(db, "account", integration.id),
      );
      servers.push({ ...entry, alias: integration.alias, id: integration.id });
      continue;
    }
    if (!integration.url) continue;
    const auth: McpAuth = {};
    if (integration.authType === "oauth") {
      const [token] = await db
        .select()
        .from(integrationOauthTokens)
        .where(
          and(
            eq(integrationOauthTokens.accountIntegrationId, integration.id),
            eq(integrationOauthTokens.accountId, integration.accountId),
            eq(integrationOauthTokens.provider, "mcp"),
            isNull(integrationOauthTokens.needsReauthAt),
          ),
        )
        .limit(1);
      if (!token) continue;
      auth.oauthExpiresAt = token.expiresAt?.toISOString() ?? null;
      auth.credentialRevision = token.credentialRevision;
    }
    const envelopes = await listEnvelopes(db, "account", integration.id);
    const headers = Object.fromEntries(
      Object.entries(envelopes).flatMap(([name, value]) =>
        name.startsWith(SECRET_NAMES.mcpHeaderPrefix)
          ? [[name.slice(SECRET_NAMES.mcpHeaderPrefix.length), value]]
          : [],
      ),
    );
    if (Object.keys(headers).length > 0) auth.headers = headers;
    if (integration.authType === "bearer") auth.bearer = envelopes[SECRET_NAMES.mcpBearerToken];
    if (integration.authType === "oauth")
      auth.oauthAccess = envelopes[SECRET_NAMES.mcpOauthAccessToken];
    servers.push({
      alias: integration.alias,
      id: integration.id,
      integrationId: integration.id,
      url: canonicalSecretUrl(integration.url),
      ...(Object.keys(auth).length > 0 ? { auth } : {}),
    });
  }
  const authorized: AgentMcpServer[] = [];
  for (const server of servers) {
    const integration = integrations.find((candidate) => candidate.id === server.id);
    if (!integration) continue;
    const credentialRevision = isStdioMcpServerEntry(server)
      ? undefined
      : server.auth?.credentialRevision;
    const after = await resolveAccessibleIntegration(db, {
      accountIntegrationId: integration.id,
      projectId,
      provider: "mcp",
    });
    if (
      !after ||
      after.lifecycleRevision !== integration.lifecycleRevision ||
      after.accessRevision !== integration.accessRevision
    )
      continue;
    if (credentialRevision !== undefined && credentialRevision !== null) {
      const [current] = await db
        .select({ revision: integrationOauthTokens.credentialRevision })
        .from(integrationOauthTokens)
        .where(
          and(
            eq(integrationOauthTokens.accountIntegrationId, integration.id),
            eq(integrationOauthTokens.accountId, integration.accountId),
            isNull(integrationOauthTokens.needsReauthAt),
          ),
        )
        .limit(1);
      if (current?.revision !== credentialRevision) continue;
    }
    authorized.push(server);
  }
  if ((await resolveAgentMcpProjectId(db, agentId)) !== projectId) return [];
  return authorized;
}

/** Safe metadata projection for session exports and inventory. */
export async function loadAgentMcpServers(
  db: AppDb,
  agentId: number,
): Promise<{ alias: string; id: string }[]> {
  return (await loadAgentMcpServerEntries(db, agentId)).map(({ alias, id }) => ({ alias, id }));
}

/** Callers allocate their configuration revision before entering this read. */
export async function buildAgentMcpServers(
  db: AppDb,
  agentId: number,
): Promise<Record<string, McpServerEntry>> {
  return Object.fromEntries(
    (await withReadConnection(db, (reader) => loadAgentMcpServerEntries(reader, agentId))).map(
      ({ alias, id: _id, ...entry }) => [alias, entry],
    ),
  );
}

/** One postcommit statement reads execution, grants, OAuth revision and sealed credentials together. */
async function readAgentMcpConfiguration(db: AppDb | Tx, agentId: number) {
  const effectiveProject = sql<string | null>`CASE
    WHEN NOT coalesce((${agents.executionRepo}->>'readOnly')::boolean, false) THEN ${tasks.projectId}
    WHEN EXISTS (SELECT 1 FROM projects target
      WHERE target.id = ${agents.executionRepo}->>'projectId' AND target.account_id = ${projects.accountId}
        AND (target.id = ${tasks.projectId} OR EXISTS (SELECT 1 FROM project_links link
          WHERE link.account_id = ${projects.accountId} AND link.source_project_id = ${tasks.projectId}
            AND link.target_project_id = target.id))) THEN ${agents.executionRepo}->>'projectId'
    ELSE NULL END`;
  const rows = await db
    .select({
      projectId: effectiveProject,
      runtimeId: agents.runtimeId,
      runtimeCapabilities: runtimes.capabilities,
      executionGeneration: agents.executionGeneration,
      spawnIncarnationId: agents.turnIncarnationId,
      integration: accountIntegrations,
      token: integrationOauthTokens,
      secret: secrets,
    })
    .from(agents)
    .leftJoin(runtimes, eq(runtimes.id, agents.runtimeId))
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .leftJoin(
      accountIntegrations,
      and(
        eq(accountIntegrations.accountId, projects.accountId),
        eq(accountIntegrations.provider, "mcp"),
        isNull(accountIntegrations.disabledAt),
        isNull(accountIntegrations.healthError),
        projectAccessSql(tasks.projectId),
        projectAccessSql(effectiveProject),
        or(
          eq(accountIntegrations.accessMode, "all_projects"),
          and(
            eq(accountIntegrations.accessMode, "selected_projects"),
            sql`exists (select 1 from ${accountIntegrationProjects} where ${accountIntegrationProjects.accountId} = ${projects.accountId}
          and ${accountIntegrationProjects.accountIntegrationId} = ${accountIntegrations.id}
          and ${accountIntegrationProjects.projectId} = ${effectiveProject})`,
          ),
        ),
        sql`not exists (select 1 from ${integrationOauthTokens} denied where denied.account_integration_id = ${accountIntegrations.id}
        and denied.needs_reauth_at is not null and ${accountIntegrations.authType} = 'oauth')`,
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
    .leftJoin(
      secrets,
      and(eq(secrets.scope, "account"), eq(secrets.scopeId, accountIntegrations.id)),
    )
    .where(eq(agents.id, agentId));
  const first = rows[0];
  if (!first) return null;
  const refreshes = new Map<
    string,
    { integrationId: string; projectId: string; credentialRevision: number }
  >();
  const servers = new Map<string, McpServerEntry>();
  for (const { integration, token, secret } of rows) {
    if (
      !integration?.alias ||
      integration.alias === "unc" ||
      (integration.mcpTransport !== "stdio" && !integration.url) ||
      (integration.authType === "oauth" && !token)
    )
      continue;
    if (integration.mcpTransport === "stdio") {
      const previous = servers.get(integration.alias);
      const entry =
        previous && isStdioMcpServerEntry(previous)
          ? previous
          : buildStdioMcpServerEntry(integration, {});
      if (secret?.name.startsWith(SECRET_NAMES.mcpEnvPrefix)) {
        const [enc, ct, extra] = secret.ciphertext.split(".");
        if (!enc || !ct || extra !== undefined) throw new Error("Invalid stored secret envelope");
        const envelope = sealedEnvelopeSchema.parse({
          v: 2,
          kid: secret.kid,
          enc,
          ct,
          bind: { purpose: secret.bindPurpose, target: secret.bindTarget, label: secret.bindLabel },
        });
        entry.env = {
          ...entry.env,
          [secret.name.slice(SECRET_NAMES.mcpEnvPrefix.length)]: envelope,
        };
      }
      servers.set(integration.alias, entry);
      continue;
    }
    if (!integration.url) continue;
    const previous = servers.get(integration.alias);
    const entry =
      previous && !isStdioMcpServerEntry(previous)
        ? previous
        : {
            integrationId: integration.id,
            url: canonicalSecretUrl(integration.url),
          };
    const auth: McpAuth = entry.auth ?? {};
    if (integration.authType === "oauth" && token) {
      if (
        first.projectId &&
        token.expiresAt &&
        token.expiresAt.getTime() <= Date.now() + 5 * 60_000
      )
        refreshes.set(integration.id, {
          integrationId: integration.id,
          projectId: first.projectId,
          credentialRevision: token.credentialRevision,
        });
      auth.oauthExpiresAt = token.expiresAt?.toISOString() ?? null;
      auth.credentialRevision = token.credentialRevision;
    }
    if (secret) {
      const [enc, ct, extra] = secret.ciphertext.split(".");
      if (!enc || !ct || extra !== undefined) throw new Error("Invalid stored secret envelope");
      const envelope = sealedEnvelopeSchema.parse({
        v: 2,
        kid: secret.kid,
        enc,
        ct,
        bind: { purpose: secret.bindPurpose, target: secret.bindTarget, label: secret.bindLabel },
      });
      if (secret.name.startsWith(SECRET_NAMES.mcpHeaderPrefix))
        auth.headers = {
          ...auth.headers,
          [secret.name.slice(SECRET_NAMES.mcpHeaderPrefix.length)]: envelope,
        };
      if (integration.authType === "bearer" && secret.name === SECRET_NAMES.mcpBearerToken)
        auth.bearer = envelope;
      if (integration.authType === "oauth" && secret.name === SECRET_NAMES.mcpOauthAccessToken)
        auth.oauthAccess = envelope;
    }
    if (Object.keys(auth).length > 0) entry.auth = auth;
    servers.set(integration.alias, entry);
  }
  return {
    owner:
      first.runtimeId && first.spawnIncarnationId
        ? {
            runtimeId: first.runtimeId,
            executionGeneration: first.executionGeneration,
            spawnIncarnationId: first.spawnIncarnationId,
          }
        : null,
    servers: Object.fromEntries(servers),
    runtimeCapabilities: first.runtimeCapabilities ?? [],
    refreshes: [...refreshes.values()],
  };
}

/** One snapshot of the committed owner and its authorized sealed server set. */
export async function loadAgentMcpPreparation(
  db: AppDb | Tx,
  agentId: number,
): Promise<{
  owner: { runtimeId: string; executionGeneration: number; spawnIncarnationId: string };
  servers: Record<string, McpServerEntry>;
} | null> {
  const preparation = await readAgentMcpConfiguration(db, agentId);
  return preparation?.owner
    ? {
        owner: preparation.owner,
        servers: filterMcpServersForCapabilities(
          preparation.servers,
          preparation.runtimeCapabilities,
        ),
      }
    : null;
}

export async function loadAgentMcpConfig(
  db: AppDb,
  agentId: number,
  options: { refreshExpiring?: boolean; revision?: number } = {},
): Promise<{ mcpConfigRevision: number; servers: Record<string, McpServerEntry> }> {
  const mcpConfigRevision = options.revision ?? (await nextMcpConfigRevision(db));
  if (options.refreshExpiring) {
    // No connection spans provider I/O. The post-refresh snapshot reloads the
    // execution projection, directed grants, credential revisions and envelopes.
    const preparation = await readAgentMcpConfiguration(db, agentId);
    if (!preparation) return { mcpConfigRevision, servers: {} };
    if (preparation.refreshes.length === 0)
      return { mcpConfigRevision, servers: preparation.servers };
    for (const refresh of preparation.refreshes) await refreshMcpOAuth(db, refresh);
    return {
      mcpConfigRevision,
      servers: (await readAgentMcpConfiguration(db, agentId))?.servers ?? {},
    };
  }
  return { mcpConfigRevision, servers: await buildAgentMcpServers(db, agentId) };
}
