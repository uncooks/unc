ALTER TABLE "slack_installation_secrets" ADD COLUMN "health_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_installation_secrets" ADD COLUMN "health_error" text;--> statement-breakpoint
ALTER TABLE "project_integrations" ALTER COLUMN "task_notifications_enabled" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "project_integrations" ALTER COLUMN "task_notifications_enabled" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "project_integrations" ALTER COLUMN "dm_personal_runtime" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "project_integrations" ALTER COLUMN "dm_personal_runtime" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "project_integrations" ALTER COLUMN "roster_scan_state" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "project_integrations" ALTER COLUMN "roster_scan_state" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "project_integrations" ALTER COLUMN "roster_scan_truncated" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "project_integrations" ALTER COLUMN "roster_scan_truncated" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "project_integrations" ALTER COLUMN "roster_warnings_overflow" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "project_integrations" ALTER COLUMN "roster_warnings_overflow" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "project_integrations" ALTER COLUMN "roster_warnings" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "project_integrations" ALTER COLUMN "roster_warnings" DROP NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "slack_installation_secrets_account_workspace_uidx" ON "slack_installation_secrets" ("account_id","external_workspace_id");--> statement-breakpoint
ALTER TABLE "project_integrations" ADD CONSTRAINT "project_integrations_slack_settings_shape_check" CHECK (("task_notifications_enabled" IS NULL
          AND "dm_personal_runtime" IS NULL
          AND "roster_scan_state" IS NULL
          AND "roster_scan_started_at" IS NULL
          AND "roster_scan_completed_at" IS NULL
          AND "roster_scan_error" IS NULL
          AND "roster_scan_truncated" IS NULL
          AND "roster_warnings_overflow" IS NULL
          AND "roster_warnings" IS NULL)
        OR
        ("task_notifications_enabled" IS NOT NULL
          AND "dm_personal_runtime" IS NOT NULL
          AND "roster_scan_state" IS NOT NULL
          AND "roster_scan_truncated" IS NOT NULL
          AND "roster_warnings_overflow" IS NOT NULL
          AND "roster_warnings" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "project_integrations" ADD CONSTRAINT "project_integrations_roster_state_check" CHECK ("roster_scan_state" IS NULL OR "roster_scan_state" IN ('pending', 'running', 'done', 'error'));--> statement-breakpoint
ALTER TABLE "project_integrations" ADD CONSTRAINT "project_integrations_roster_overflow_check" CHECK ("roster_warnings_overflow" IS NULL OR "roster_warnings_overflow" >= 0);