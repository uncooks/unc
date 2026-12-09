ALTER TABLE "git_push_requests" ADD COLUMN "credential_fence" jsonb;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD COLUMN "renewal_credential_fence" jsonb;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "forge_repo_id" text;