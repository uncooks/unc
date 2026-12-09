ALTER TABLE "slack_result_cards" ALTER COLUMN "next_attempt_at" SET DEFAULT date_trunc('milliseconds', now());--> statement-breakpoint
ALTER TABLE "slack_result_cards" ALTER COLUMN "created_at" SET DEFAULT date_trunc('milliseconds', now());--> statement-breakpoint
ALTER TABLE "slack_result_cards" ALTER COLUMN "updated_at" SET DEFAULT date_trunc('milliseconds', now());