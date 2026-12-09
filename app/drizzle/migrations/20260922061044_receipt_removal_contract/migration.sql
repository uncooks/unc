DROP TABLE "result_command_receipts";--> statement-breakpoint
DROP TABLE "result_review_command_receipts";--> statement-breakpoint
DROP TABLE "task_command_receipts";--> statement-breakpoint
ALTER TABLE "task_effect_origins" ADD COLUMN "mutation_hash" char(64);--> statement-breakpoint
ALTER TABLE "result_attempts" ALTER COLUMN "validation_required" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "result_reviews" ALTER COLUMN "action_revision" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "result_reviews_task_authority_uidx" ON "result_reviews" ("task_id",(CASE
          WHEN "actor_user_id" IS NOT NULL THEN 'user:' || "actor_user_id"
          WHEN "goalie_agent_id" IS NOT NULL THEN 'agent:' || "goalie_agent_id"::text
          WHEN "decision" = 'provider_merge' THEN 'provider'
          ELSE 'system:' || "ingress"
        END),"command_id") WHERE "owning_goal_task_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "result_reviews_goal_authority_uidx" ON "result_reviews" ("command_id") WHERE "owning_goal_task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_reviews_owning_goal_task_idx" ON "result_reviews" ("owning_goal_task_id");--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_action_revision_check" CHECK ("action_revision" >= 1);--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_state_check" CHECK ("state" IN ('pending', 'committed'));--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_state_shape_check" CHECK ((
        "state" = 'pending'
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