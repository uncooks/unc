ALTER TABLE "result_reviews" ADD COLUMN "parent_acceptance" jsonb;--> statement-breakpoint
ALTER TABLE "finding_decisions" DROP CONSTRAINT "finding_decisions_actor_kind_check", ADD CONSTRAINT "finding_decisions_actor_kind_check" CHECK ("actor_kind" IN ('user', 'goalie', 'collab_parent', 'coordinator', 'validator', 'system'));--> statement-breakpoint
ALTER TABLE "task_results" DROP CONSTRAINT "task_results_acceptance_cause_check", ADD CONSTRAINT "task_results_acceptance_cause_check" CHECK ("acceptance_cause" IS NULL OR "acceptance_cause" IN ('historical_success', 'provider_merge', 'automatic_acceptance', 'member_acceptance', 'member_completion', 'member_override', 'goalie_acceptance', 'parent_acceptance'));--> statement-breakpoint
ALTER TABLE "task_results" DROP CONSTRAINT "task_results_acceptance_authority_check", ADD CONSTRAINT "task_results_acceptance_authority_check" CHECK (CASE
        WHEN "state" <> 'accepted'
          THEN "acceptance_actor_kind" IS NULL AND "acceptance_actor_id" IS NULL
        WHEN "acceptance_cause" IN ('historical_success', 'provider_merge', 'automatic_acceptance')
          THEN "acceptance_actor_kind" IS NULL AND "acceptance_actor_id" IS NULL
        WHEN "acceptance_cause" IN ('member_acceptance', 'member_completion', 'member_override')
          THEN "acceptance_actor_kind" = 'user' AND "acceptance_actor_id" IS NOT NULL
        WHEN "acceptance_cause" IN ('goalie_acceptance', 'parent_acceptance')
          THEN "acceptance_actor_kind" = 'agent' AND "acceptance_actor_id" IS NOT NULL
        ELSE true
      END);