ALTER TABLE "goal_review_repair_items" ADD COLUMN "source_kind" text DEFAULT 'validation_finding' NOT NULL;--> statement-breakpoint
ALTER TABLE "goal_review_repair_items" ADD COLUMN "source_ref" text;--> statement-breakpoint
ALTER TABLE "goal_review_repair_items" ALTER COLUMN "decision_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "goal_review_repair_items" ADD CONSTRAINT "goal_review_repair_items_source_check" CHECK (("source_kind" = 'validation_finding' AND "decision_id" IS NOT NULL) OR ("source_kind" = 'merge_conflict' AND "decision_id" IS NULL AND "source_ref" IS NOT NULL));