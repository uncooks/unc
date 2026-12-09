ALTER TABLE "result_attempts" ADD COLUMN "validation_required" boolean;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD COLUMN "action_revision" integer;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD COLUMN "state" text DEFAULT 'committed' NOT NULL;