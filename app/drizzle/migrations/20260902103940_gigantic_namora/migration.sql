ALTER TABLE "agents" ADD COLUMN "workspace_cleaned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "workspace_clean_claim_id" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "workspace_clean_claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "cleanup_command" text;