ALTER TABLE "agents" RENAME COLUMN "runtime_quota_reset_at" TO "retry_not_before";--> statement-breakpoint
ALTER INDEX "agents_runtime_quota_blocked_idx" RENAME TO "agents_runtime_retry_armed_idx";--> statement-breakpoint
ALTER INDEX "agents_scheduler_quota_resume_candidates_idx" RENAME TO "agents_scheduler_retry_resume_candidates_idx";--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "retry_reason" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "last_error_kind" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "last_error_provider_code" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "last_error_message" text;--> statement-breakpoint
DROP INDEX "agents_runtime_retry_armed_idx";--> statement-breakpoint
CREATE INDEX "agents_runtime_retry_armed_idx" ON "agents" ("runtime_id","retry_not_before") WHERE "retry_not_before" IS NOT NULL;--> statement-breakpoint
DROP INDEX "agents_scheduler_retry_resume_candidates_idx";--> statement-breakpoint
CREATE INDEX "agents_scheduler_retry_resume_candidates_idx" ON "agents" ("id") WHERE "state" = 'errored' AND "retry_not_before" IS NOT NULL;