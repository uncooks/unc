CREATE TYPE "integration_disabled_reason" AS ENUM('uninstalled', 'revoked', 'disconnected', 'project_deleted', 'access_revoked');--> statement-breakpoint
ALTER TABLE "project_mcp_oauth_tokens" DROP CONSTRAINT "project_mcp_oauth_tokens_server_id_project_mcp_servers_id_fkey";--> statement-breakpoint
DROP TABLE "project_mcp_oauth_tokens";--> statement-breakpoint
DROP TABLE "project_mcp_servers";--> statement-breakpoint
ALTER TABLE "project_integrations" ALTER COLUMN "disabled_reason" SET DATA TYPE "integration_disabled_reason" USING "disabled_reason"::"integration_disabled_reason";--> statement-breakpoint
ALTER TABLE "project_integrations" ADD CONSTRAINT "project_integrations_account_integration_fkey" FOREIGN KEY ("account_id","account_integration_id") REFERENCES "account_integrations"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD CONSTRAINT "project_integrations_binding_revision_check" CHECK ("binding_revision" >= 0);--> statement-breakpoint
ALTER TABLE "project_integrations" ADD CONSTRAINT "project_integrations_provider_check" CHECK ("provider" = 'slack');