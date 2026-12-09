ALTER TABLE "external_failure_blocked_work" ADD COLUMN "unblock_pending_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "external_failure_blocked_work" ADD COLUMN "unblock_episode" integer;--> statement-breakpoint
CREATE INDEX "external_failure_blocked_work_pending_idx" ON "external_failure_blocked_work" ("unblock_pending_at") WHERE "unblock_pending_at" IS NOT NULL;