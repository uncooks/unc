ALTER TABLE "project_integrations" DROP CONSTRAINT "project_integrations_lifecycle_revision_check";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP CONSTRAINT "project_integrations_provider_check";--> statement-breakpoint
DROP INDEX "project_integrations_project_provider_workspace_uidx";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "provider";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "external_workspace_id";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "external_workspace_name";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "bot_token";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "signing_secret";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "bot_user_id";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "app_id";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "lifecycle_revision";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "health_checked_at";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "health_error";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "rate_limited_at";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "rate_limited_minute";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "last_inbound_event_at";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "last_inbound_event_type";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "last_inbound_event_channel_id";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "self_serve_claim_enabled";--> statement-breakpoint
ALTER TABLE "project_integrations" ALTER COLUMN "account_integration_id" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "project_integrations_account_integration_project_uidx" ON "project_integrations" ("account_integration_id","project_id");--> statement-breakpoint
ALTER TABLE "account_integrations" DROP CONSTRAINT "account_integrations_provider_shape_check", ADD CONSTRAINT "account_integrations_provider_shape_check" CHECK (("provider" = 'slack'
          AND "external_workspace_id" IS NOT NULL
          AND "bot_token" IS NOT NULL
          AND "signing_secret" IS NOT NULL
          AND "bot_user_id" IS NOT NULL
          AND "self_serve_claim_enabled" IS NOT NULL
          AND "alias" IS NULL
          AND "url" IS NULL
          AND "auth_type" IS NULL
          AND "bearer_token" IS NULL
          AND "oauth_client_id" IS NULL
          AND "oauth_scopes" IS NULL
          AND "oauth_client_source" IS NULL
          AND "oauth_client_redirect_uri" IS NULL
          AND "oauth_client_scope" IS NULL
          AND "static_headers" IS NULL)
        OR ("provider" = 'mcp'
          AND "alias" IS NOT NULL
          AND "url" IS NOT NULL
          AND "auth_type" IS NOT NULL
          AND "external_workspace_id" IS NULL
          AND "external_workspace_name" IS NULL
          AND "bot_token" IS NULL
          AND "signing_secret" IS NULL
          AND "bot_user_id" IS NULL
          AND "app_id" IS NULL
          AND "self_serve_claim_enabled" IS NULL
          AND "default_project_id" IS NULL
          AND "rate_limited_at" IS NULL
          AND "rate_limited_minute" IS NULL
          AND "last_inbound_event_at" IS NULL
          AND "last_inbound_event_type" IS NULL
          AND "last_inbound_event_channel_id" IS NULL));