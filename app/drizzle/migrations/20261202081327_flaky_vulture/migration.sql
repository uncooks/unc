ALTER TABLE "slack_result_card_projections" ADD COLUMN "provider_warnings" jsonb;--> statement-breakpoint
ALTER TABLE "slack_result_card_projections" ADD COLUMN "provider_observed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_result_card_projections" ADD COLUMN "provider_observed_generation" integer;--> statement-breakpoint
ALTER TABLE "slack_result_card_renders" ADD COLUMN "provider_warnings" jsonb;