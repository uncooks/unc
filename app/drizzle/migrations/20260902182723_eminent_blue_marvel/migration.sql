ALTER TABLE "account_integrations" DROP CONSTRAINT "account_integrations_default_project_id_projects_id_fkey";--> statement-breakpoint
ALTER TABLE "account_integrations" DROP CONSTRAINT "account_integrations_provider_shape_check";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP CONSTRAINT "project_integrations_slack_settings_shape_check";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP CONSTRAINT "project_integrations_roster_state_check";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP CONSTRAINT "project_integrations_roster_overflow_check";--> statement-breakpoint
DROP INDEX "account_integrations_account_workspace_uidx";--> statement-breakpoint
ALTER TABLE "account_integrations" DROP COLUMN "external_workspace_id";--> statement-breakpoint
ALTER TABLE "account_integrations" DROP COLUMN "external_workspace_name";--> statement-breakpoint
ALTER TABLE "account_integrations" DROP COLUMN "bot_token";--> statement-breakpoint
ALTER TABLE "account_integrations" DROP COLUMN "signing_secret";--> statement-breakpoint
ALTER TABLE "account_integrations" DROP COLUMN "bot_user_id";--> statement-breakpoint
ALTER TABLE "account_integrations" DROP COLUMN "app_id";--> statement-breakpoint
ALTER TABLE "account_integrations" DROP COLUMN "self_serve_claim_enabled";--> statement-breakpoint
ALTER TABLE "account_integrations" DROP COLUMN "default_project_id";--> statement-breakpoint
ALTER TABLE "account_integrations" DROP COLUMN "rate_limited_at";--> statement-breakpoint
ALTER TABLE "account_integrations" DROP COLUMN "rate_limited_minute";--> statement-breakpoint
ALTER TABLE "account_integrations" DROP COLUMN "last_inbound_event_at";--> statement-breakpoint
ALTER TABLE "account_integrations" DROP COLUMN "last_inbound_event_type";--> statement-breakpoint
ALTER TABLE "account_integrations" DROP COLUMN "last_inbound_event_channel_id";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "task_notifications_enabled";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "dm_personal_runtime";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "roster_scan_state";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "roster_scan_started_at";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "roster_scan_completed_at";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "roster_scan_error";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "roster_scan_truncated";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "roster_warnings_overflow";--> statement-breakpoint
ALTER TABLE "project_integrations" DROP COLUMN "roster_warnings";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "deliverable";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "lifecycle";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "merge_commit_sha";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "summary";--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "delivery_code" SET DEFAULT 'required';--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "delivery_code" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "result_requirement" SET DEFAULT 'required';--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "result_requirement" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD CONSTRAINT "account_integrations_provider_shape_v2_check" CHECK (("provider" = 'slack'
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
          AND "auth_type" IS NOT NULL));