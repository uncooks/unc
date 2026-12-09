ALTER TABLE "result_review_command_receipts" DROP CONSTRAINT "result_review_command_receipts_action_check", ADD CONSTRAINT "result_review_command_receipts_action_check" CHECK ("action" IS NULL OR "action" IN ('accept', 'changes_requested', 'member_completion', 'member_override', 'provider_merge'));--> statement-breakpoint
ALTER TABLE "result_reviews" DROP CONSTRAINT "result_reviews_decision_check", ADD CONSTRAINT "result_reviews_decision_check" CHECK ("decision" IN ('accept', 'changes_requested', 'member_completion', 'member_override', 'provider_merge'));--> statement-breakpoint
ALTER TABLE "result_reviews" DROP CONSTRAINT "result_reviews_actor_check", ADD CONSTRAINT "result_reviews_actor_check" CHECK ((
        "decision" = 'provider_merge'
        AND (
          (
            "actor_user_id" IS NULL
            AND "goalie_agent_id" IS NULL
            AND "provider_merge_observation_id" IS NOT NULL
            AND "ingress" = 'git_webhook'
          ) OR (
            "provider_merge_observation_id" IS NULL
            AND (("actor_user_id" IS NOT NULL)::int + ("goalie_agent_id" IS NOT NULL)::int = 1)
          )
        )
      ) OR (
        "decision" = 'accept'
        AND "provider_merge_observation_id" IS NULL
        AND (("actor_user_id" IS NOT NULL)::int + ("goalie_agent_id" IS NOT NULL)::int <= 1)
      ) OR (
        "decision" IN ('member_completion', 'member_override')
        AND "provider_merge_observation_id" IS NULL
        AND "actor_user_id" IS NOT NULL
        AND "goalie_agent_id" IS NULL
        AND "ingress" = 'browser'
      ) OR (
        "decision" NOT IN ('provider_merge', 'accept', 'member_completion', 'member_override')
        AND "provider_merge_observation_id" IS NULL
        AND (("actor_user_id" IS NOT NULL)::int + ("goalie_agent_id" IS NOT NULL)::int = 1)
      ));--> statement-breakpoint
ALTER TABLE "task_results" DROP CONSTRAINT "task_results_acceptance_cause_check", ADD CONSTRAINT "task_results_acceptance_cause_check" CHECK ("acceptance_cause" IS NULL OR "acceptance_cause" IN ('historical_success', 'provider_merge', 'automatic_acceptance', 'member_acceptance', 'member_completion', 'member_override', 'goalie_acceptance'));--> statement-breakpoint
ALTER TABLE "task_results" DROP CONSTRAINT "task_results_acceptance_authority_check", ADD CONSTRAINT "task_results_acceptance_authority_check" CHECK (CASE
        WHEN "state" <> 'accepted'
          THEN "acceptance_actor_kind" IS NULL AND "acceptance_actor_id" IS NULL
        WHEN "acceptance_cause" IN ('historical_success', 'provider_merge', 'automatic_acceptance')
          THEN "acceptance_actor_kind" IS NULL AND "acceptance_actor_id" IS NULL
        WHEN "acceptance_cause" IN ('member_acceptance', 'member_completion', 'member_override')
          THEN "acceptance_actor_kind" = 'user' AND "acceptance_actor_id" IS NOT NULL
        WHEN "acceptance_cause" = 'goalie_acceptance'
          THEN "acceptance_actor_kind" = 'agent' AND "acceptance_actor_id" IS NOT NULL
        ELSE true
      END);