ALTER TABLE "mcp_oauth_pending" RENAME COLUMN "project_id" TO "account_id";--> statement-breakpoint
ALTER TABLE "mcp_oauth_pending" RENAME COLUMN "server_id" TO "account_integration_id";--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" RENAME COLUMN "integration_lifecycle_revision" TO "integration_revision";--> statement-breakpoint
ALTER TABLE "mcp_oauth_pending" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_event_notices" ADD COLUMN "account_integration_id" text NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "account_integration_id" text NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "binding_revision" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_event_notices" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_event_notices" ALTER COLUMN "integration_id" DROP NOT NULL;--> statement-breakpoint
DROP INDEX "slack_event_notices_target_purpose_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "slack_event_notices_target_purpose_uidx" ON "slack_event_notices" ("account_integration_id","channel_id","message_ts","purpose");--> statement-breakpoint
DROP INDEX "slack_pending_dm_decisions_pending_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "slack_pending_dm_decisions_pending_uidx" ON "slack_pending_dm_decisions" ("account_integration_id","channel_id","user_id") WHERE resolution = 'pending';--> statement-breakpoint
ALTER TABLE "mcp_oauth_pending" ADD CONSTRAINT "mcp_oauth_pending_integration_fkey" FOREIGN KEY ("account_id","account_integration_id") REFERENCES "account_integrations"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_event_notices" ADD CONSTRAINT "slack_event_notices_account_integration_fkey" FOREIGN KEY ("account_id","account_integration_id") REFERENCES "account_integrations"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD CONSTRAINT "slack_pending_dm_decisions_account_integration_fkey" FOREIGN KEY ("account_id","account_integration_id") REFERENCES "account_integrations"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_event_notices" ADD CONSTRAINT "slack_event_notices_binding_pair_check" CHECK (("project_id" IS NULL) = ("integration_id" IS NULL));