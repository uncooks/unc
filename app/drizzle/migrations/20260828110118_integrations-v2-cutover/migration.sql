-- Slack is intentionally a hard cut. User tasks survive, but every Slack
-- delivery, identity-claim, DM claim and conversation link is discarded before
-- the project binding rows are removed.
DELETE FROM "outbound_external_file_uploads";--> statement-breakpoint
DELETE FROM "inbound_provider_files";--> statement-breakpoint
DELETE FROM "inbound_provider_message_revisions";--> statement-breakpoint
DELETE FROM "inbound_provider_messages";--> statement-breakpoint
DELETE FROM "slack_pending_dm_messages";--> statement-breakpoint
DELETE FROM "slack_pending_dm_decisions";--> statement-breakpoint
DELETE FROM "slack_task_notifications";--> statement-breakpoint
DELETE FROM "slack_event_notices";--> statement-breakpoint
DELETE FROM "outbound_external_messages";--> statement-breakpoint
DELETE FROM "external_identity_claims";--> statement-breakpoint
DELETE FROM "task_external_ref_audit_facts" WHERE "provider" = 'slack';--> statement-breakpoint
DELETE FROM "task_external_refs" WHERE "provider" = 'slack';--> statement-breakpoint
UPDATE "tasks" SET "integration_id" = NULL WHERE "integration_id" IS NOT NULL;--> statement-breakpoint
DELETE FROM "project_integrations";--> statement-breakpoint

-- MCP keeps the newest server for each account-local alias. Its id remains the
-- public proxy id, so live agent configuration keeps resolving after cutover.
WITH "ranked_mcp" AS (
  SELECT
    "server".*,
    "project"."account_id",
    row_number() OVER (
      PARTITION BY "project"."account_id", "server"."alias"
      ORDER BY "server"."created_at" DESC, "server"."id" DESC
    ) AS "winner_rank"
  FROM "project_mcp_servers" AS "server"
  INNER JOIN "projects" AS "project" ON "project"."id" = "server"."project_id"
)
INSERT INTO "account_integrations" (
  "id",
  "account_id",
  "provider",
  "access_mode",
  "display_name",
  "alias",
  "url",
  "auth_type",
  "bearer_token",
  "oauth_client_id",
  "oauth_scopes",
  "oauth_client_source",
  "oauth_client_redirect_uri",
  "oauth_client_scope",
  "static_headers",
  "created_by",
  "created_at",
  "updated_at"
)
SELECT
  "id",
  "account_id",
  'mcp'::"integration_provider",
  'all_projects'::"integration_access_mode",
  "alias",
  "alias",
  "url",
  "auth_type",
  "bearer_token",
  "oauth_client_id",
  "oauth_scopes",
  "oauth_client_source",
  "oauth_client_redirect_uri",
  "oauth_client_scope",
  "static_headers",
  NULL,
  "created_at",
  "created_at"
FROM "ranked_mcp"
WHERE "winner_rank" = 1;--> statement-breakpoint

WITH "ranked_mcp" AS (
  SELECT
    "server"."id",
    "project"."account_id",
    row_number() OVER (
      PARTITION BY "project"."account_id", "server"."alias"
      ORDER BY "server"."created_at" DESC, "server"."id" DESC
    ) AS "winner_rank"
  FROM "project_mcp_servers" AS "server"
  INNER JOIN "projects" AS "project" ON "project"."id" = "server"."project_id"
)
INSERT INTO "integration_oauth_tokens" (
  "id",
  "account_id",
  "provider",
  "account_integration_id",
  "access_token",
  "refresh_token",
  "expires_at",
  "token_endpoint",
  "updated_at"
)
SELECT
  "token"."id",
  "ranked_mcp"."account_id",
  'mcp'::"integration_provider",
  "ranked_mcp"."id",
  "token"."access_token",
  "token"."refresh_token",
  "token"."expires_at",
  "token"."token_endpoint",
  "token"."updated_at"
FROM "ranked_mcp"
INNER JOIN "project_mcp_oauth_tokens" AS "token" ON "token"."server_id" = "ranked_mcp"."id"
WHERE "ranked_mcp"."winner_rank" = 1;--> statement-breakpoint

DELETE FROM "mcp_oauth_pending";
