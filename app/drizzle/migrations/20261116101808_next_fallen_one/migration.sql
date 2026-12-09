ALTER TABLE "account_keys" ADD COLUMN "retire_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "account_keys" ADD COLUMN "retired_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "account_keys" ADD COLUMN "reseal_last_error" text;--> statement-breakpoint
ALTER TABLE "account_keys" ADD COLUMN "reseal_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "account_keys" ADD COLUMN "reseal_claim_token" text;--> statement-breakpoint
ALTER TABLE "account_keys" ADD COLUMN "reseal_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "store_encrypted" boolean;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "store_key_kid" text;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "store_reported_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "account_keys_reseal_due_idx" ON "account_keys" ("reseal_due_at","id") WHERE "reseal_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "account_keys_reseal_claim_idx" ON "account_keys" ("reseal_claim_until","id") WHERE "reseal_claim_until" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "account_keys" DROP CONSTRAINT "account_keys_status_check", ADD CONSTRAINT "account_keys_status_check" CHECK ("status" IN ('active', 'retiring', 'retired'));--> statement-breakpoint
ALTER TABLE "git_push_requests" DROP CONSTRAINT "git_push_requests_error_class_check", ADD CONSTRAINT "git_push_requests_error_class_check" CHECK ("error_class" IS NULL OR ("state" = 'failed' AND "error_class" IN ('transient', 'permanent', 'conflict', 'remote_head_moved', 'credential_expired', 'credential_reissue_exhausted', 'redaction_capacity_exceeded', 'credential_key_retired')));