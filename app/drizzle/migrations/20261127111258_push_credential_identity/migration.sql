ALTER TABLE "git_push_requests" ADD COLUMN "credential_identity" jsonb;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD COLUMN "renewal_credential_identity" jsonb;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD COLUMN "renewal_delivered_at" timestamp with time zone;