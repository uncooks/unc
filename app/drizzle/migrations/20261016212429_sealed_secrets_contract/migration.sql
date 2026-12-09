ALTER TABLE "account_integrations" DROP COLUMN "bearer_token";--> statement-breakpoint
ALTER TABLE "account_integrations" DROP COLUMN "static_headers";--> statement-breakpoint
ALTER TABLE "integration_oauth_tokens" DROP COLUMN "access_token";--> statement-breakpoint
ALTER TABLE "integration_oauth_tokens" DROP COLUMN "refresh_token";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "git_token";--> statement-breakpoint
ALTER TABLE "runtimes" DROP COLUMN "env";