DROP INDEX "task_child_admissions_principal_idx";--> statement-breakpoint
ALTER TABLE "result_reviews" ADD COLUMN "deleted_goalie_agent_id" integer;--> statement-breakpoint
DROP INDEX "result_reviews_task_authority_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "result_reviews_task_authority_uidx" ON "result_reviews" ("task_id",(CASE
          WHEN "actor_user_id" IS NOT NULL THEN 'user:' || "actor_user_id"
          WHEN coalesce("goalie_agent_id", "deleted_goalie_agent_id") IS NOT NULL THEN 'agent:' || coalesce("goalie_agent_id", "deleted_goalie_agent_id")::text
          WHEN "decision" = 'provider_merge' THEN 'provider'
          ELSE 'system:' || "ingress"
        END),"command_id") WHERE "owning_goal_task_id" IS NULL;--> statement-breakpoint
ALTER TABLE "result_reviews" DROP CONSTRAINT "result_reviews_exact_actor_check", ADD CONSTRAINT "result_reviews_exact_actor_check" CHECK (num_nonnulls("goalie_agent_id", "deleted_goalie_agent_id") <= 1 AND ((
        "decision" IN ('provider_merge', 'provider_close')
        AND (
          (
            "actor_user_id" IS NULL
            AND coalesce("goalie_agent_id", "deleted_goalie_agent_id") IS NULL
            AND (
              ("decision" = 'provider_merge' AND "provider_event_receipt_id" IS NOT NULL)
              OR ("decision" = 'provider_close' AND "provider_event_receipt_id" IS NOT NULL)
            )
            AND "ingress" = 'git_webhook'
          ) OR (
            "decision" = 'provider_merge'
            AND
            "provider_event_receipt_id" IS NULL
            AND (("actor_user_id" IS NOT NULL)::int + (coalesce("goalie_agent_id", "deleted_goalie_agent_id") IS NOT NULL)::int = 1)
          )
        )
      ) OR (
        "decision" = 'accept'
        AND (("actor_user_id" IS NOT NULL)::int + (coalesce("goalie_agent_id", "deleted_goalie_agent_id") IS NOT NULL)::int <= 1)
      ) OR (
        "decision" IN ('member_completion', 'member_override')
        AND "actor_user_id" IS NOT NULL
        AND coalesce("goalie_agent_id", "deleted_goalie_agent_id") IS NULL
        AND "ingress" = 'browser'
      ) OR (
        "decision" = 'changes_requested'
        AND "ingress" IN ('git_webhook', 'effect_callback')
        AND "actor_user_id" IS NULL
        AND coalesce("goalie_agent_id", "deleted_goalie_agent_id") IS NULL
      ) OR (
        "decision" NOT IN ('provider_merge', 'provider_close', 'accept', 'member_completion', 'member_override')
        AND (("actor_user_id" IS NOT NULL)::int + (coalesce("goalie_agent_id", "deleted_goalie_agent_id") IS NOT NULL)::int = 1)
      )));