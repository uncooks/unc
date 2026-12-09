ALTER TABLE "git_push_requests" ADD COLUMN "credential_reissue_reason" text;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD COLUMN "credential_user_fence" jsonb;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD COLUMN "renewal_credential_user_fence" jsonb;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD COLUMN "renewal_credential_principal" text;