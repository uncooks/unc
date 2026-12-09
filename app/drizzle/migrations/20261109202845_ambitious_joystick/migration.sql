ALTER TABLE "result_reviews" ADD COLUMN "abandonment_code" text;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD COLUMN "abandoned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "result_document_generation" integer;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "result_document_execution_state" text;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "result_document_execution_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "result_document_review_id" text;--> statement-breakpoint
ALTER TABLE "task_effects" ADD CONSTRAINT "task_effects_result_document_review_id_result_reviews_id_fkey" FOREIGN KEY ("result_document_review_id") REFERENCES "result_reviews"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_abandonment_check" CHECK (("state" = 'abandoned') = ("abandonment_code" IS NOT NULL AND "abandoned_at" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "task_effects" ADD CONSTRAINT "task_effects_document_execution_check" CHECK ((
      ("result_document_generation" IS NULL OR "result_document_generation" >= 0)
      AND ("effect_kind" = 'result_document_apply' OR ("result_document_generation" IS NULL AND "result_document_execution_state" IS NULL AND "result_document_execution_started_at" IS NULL AND "result_document_review_id" IS NULL))
      AND ("result_document_execution_state" IS NULL
        OR ("result_document_execution_state" IN ('not_started', 'released') AND "result_document_execution_started_at" IS NULL)
        OR ("result_document_execution_state" IN ('started', 'settled') AND "result_document_execution_started_at" IS NOT NULL))
    ));--> statement-breakpoint
ALTER TABLE "result_reviews" DROP CONSTRAINT "result_reviews_state_check", ADD CONSTRAINT "result_reviews_state_check" CHECK ("state" IN ('pending', 'committed', 'abandoned'));--> statement-breakpoint
ALTER TABLE "result_reviews" DROP CONSTRAINT "result_reviews_state_shape_check", ADD CONSTRAINT "result_reviews_state_shape_check" CHECK ((
        "state" IN ('pending', 'abandoned')
        AND "accepted_head_sha" IS NULL
        AND "goal_merge_sha" IS NULL
      ) OR (
        "state" = 'committed'
        AND (
          "decision" <> 'accept'
          OR "owning_goal_task_id" IS NULL
          OR ("accepted_head_sha" IS NOT NULL AND "goal_merge_sha" IS NOT NULL)
        )
      ));