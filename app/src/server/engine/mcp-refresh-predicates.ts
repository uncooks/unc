import { sql, type SQL } from "drizzle-orm";
import { integrationOauthTokens as tokens } from "@/server/db/schema";
import {
  externalCauseBlockedSql,
  externalBlockedWorkSql,
} from "@/server/external-failure/predicates";
import { SECRET_NAMES, secretExistsSql } from "@/server/kbs/secrets-store";

export function mcpRefreshSuppressedSql(now?: SQL) {
  return sql<boolean>`(${externalCauseBlockedSql(
    {
      accountId: sql`${tokens.accountId}`,
      system: "mcp",
      scopeKey: sql`'integration:' || ${tokens.accountIntegrationId}`,
      credentialKey: sql`'mcp:' || ${tokens.accountIntegrationId}`,
      workKind: "mcp_oauth_refresh:McpOAuthRefresh",
    },
    now,
  )} OR ${externalBlockedWorkSql("integration_oauth_tokens", sql`${tokens.id}`)})`;
}

const replayReady = (runtimeId: string | SQL, clock: SQL) =>
  sql`provider = 'mcp' AND refresh_runtime_id = ${runtimeId}
    AND refresh_lease_id IS NOT NULL AND refresh_lease_until <= ${clock} AND needs_reauth_at IS NULL`;

export function mcpReplayCandidateSql(runtimeId: string | SQL, clock: SQL) {
  return sql`EXISTS (SELECT 1 FROM integration_oauth_tokens WHERE ${replayReady(runtimeId, clock)})`;
}

/** Replay uses the original command's ULID timestamp, not the renewed lease time. */
export function mcpReplayDemandSql(runtimeId: string | SQL, servingAccount: SQL, clock: SQL) {
  return sql`EXISTS (SELECT 1 FROM integration_oauth_tokens
    WHERE ${replayReady(runtimeId, clock)} AND NOT ${mcpRefreshSuppressedSql(clock)}
      AND split_part(refresh_lease_id, ':', 1) ~ '^[0-7][0-9A-HJKMNP-TV-Z]{25}$'
      AND (SELECT sum((strpos('0123456789ABCDEFGHJKMNPQRSTVWXYZ',substr(refresh_lease_id,pos,1))-1)::bigint << (5*(10-pos)))
        FROM generate_series(1,10) pos) > extract(epoch FROM (${clock} - interval '24 hours')) * 1000
      AND EXISTS (SELECT 1 FROM account_integrations i
        WHERE i.account_id = ${servingAccount} AND i.account_id = integration_oauth_tokens.account_id
          AND i.id = integration_oauth_tokens.account_integration_id AND i.provider = 'mcp' AND i.auth_type = 'oauth'
          AND i.url IS NOT NULL AND i.disabled_at IS NULL AND i.health_error IS NULL
          AND EXISTS (SELECT 1 FROM projects p WHERE p.account_id = i.account_id AND (i.access_mode = 'all_projects'
            OR EXISTS (SELECT 1 FROM account_integration_projects g WHERE g.account_id = i.account_id
              AND g.account_integration_id = i.id AND g.project_id = p.id))))
      AND ${secretExistsSql("account", sql`integration_oauth_tokens.account_integration_id`, SECRET_NAMES.mcpOauthRefreshToken)})`;
}
