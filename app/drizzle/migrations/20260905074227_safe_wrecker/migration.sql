ALTER TABLE "task_initial_assignment_intents" ADD COLUMN "postlude_lease_token" text;--> statement-breakpoint
ALTER TABLE "task_initial_assignment_intents" ADD COLUMN "postlude_lease_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_initial_assignment_intents" ADD COLUMN "postlude_completed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_scheduler_claims" ALTER COLUMN "expected_revision" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "agents_scheduler_retry_resume_candidates_v2_idx" ON "agents" ("id") WHERE "state" IN ('errored', 'unknown') AND "retry_not_before" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "task_initial_assignment_intents" ADD CONSTRAINT "task_initial_assignment_intents_postlude_lease_pair_check" CHECK (("postlude_lease_token" IS NULL) = ("postlude_lease_expires_at" IS NULL));