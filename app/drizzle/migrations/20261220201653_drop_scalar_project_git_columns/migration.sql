DROP INDEX "projects_forge_seed_targets_idx";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "repo_url";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "default_branch";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "git_provider";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "forge_repo_id";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "forge_automation";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "forge_automation_epoch";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "git_token_login";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "git_token_email";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "webhook_secret_ciphertext";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "webhook_id";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "webhook_cutover_integration_id";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "webhook_events_version";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "webhook_integration_id";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "webhook_replacement_pending_at";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "webhook_bot_denied";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "webhook_setup_failure";