ALTER TABLE "result_reviews" DROP CONSTRAINT "result_reviews_actor_check", ADD CONSTRAINT "result_reviews_actor_check" CHECK (CASE
        WHEN "decision" = 'accept'
          THEN ("actor_user_id" IS NOT NULL)::int + ("goalie_agent_id" IS NOT NULL)::int <= 1
        ELSE ("actor_user_id" IS NOT NULL)::int + ("goalie_agent_id" IS NOT NULL)::int = 1
      END);--> statement-breakpoint
ALTER TABLE "task_results" DROP CONSTRAINT "task_results_acceptance_cause_check", ADD CONSTRAINT "task_results_acceptance_cause_check" CHECK ("acceptance_cause" IS NULL OR "acceptance_cause" IN ('historical_success', 'provider_merge', 'automatic_acceptance', 'member_acceptance', 'member_override', 'goalie_acceptance'));--> statement-breakpoint
ALTER TABLE "task_results" DROP CONSTRAINT "task_results_acceptance_authority_check", ADD CONSTRAINT "task_results_acceptance_authority_check" CHECK (CASE
        WHEN "state" <> 'accepted'
          THEN "acceptance_actor_kind" IS NULL AND "acceptance_actor_id" IS NULL
        WHEN "acceptance_cause" IN ('historical_success', 'provider_merge', 'automatic_acceptance')
          THEN "acceptance_actor_kind" IS NULL AND "acceptance_actor_id" IS NULL
        WHEN "acceptance_cause" IN ('member_acceptance', 'member_override')
          THEN "acceptance_actor_kind" = 'user' AND "acceptance_actor_id" IS NOT NULL
        WHEN "acceptance_cause" = 'goalie_acceptance'
          THEN "acceptance_actor_kind" = 'agent' AND "acceptance_actor_id" IS NOT NULL
        ELSE true
      END);