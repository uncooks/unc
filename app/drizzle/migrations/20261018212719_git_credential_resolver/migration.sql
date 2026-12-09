ALTER TABLE "git_push_requests" ADD COLUMN "actor_user_id" text;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD COLUMN "command" jsonb;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD COLUMN "credential_principal" text;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD COLUMN "credential_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD COLUMN "renewal_request_id" text;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD COLUMN "renewal_command" jsonb;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "redaction_needle_count" integer;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "redaction_needle_bytes" integer;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "redaction_full" boolean;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD CONSTRAINT "git_push_requests_actor_user_id_users_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "git_push_requests" DROP CONSTRAINT "git_push_requests_error_class_check", ADD CONSTRAINT "git_push_requests_error_class_check" CHECK ("error_class" IS NULL OR ("state" = 'failed' AND "error_class" IN ('transient', 'permanent', 'conflict', 'credential_expired')));