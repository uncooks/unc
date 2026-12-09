ALTER TABLE "git_push_requests" ADD COLUMN "merge_check_base" text;--> statement-breakpoint
ALTER TABLE "git_push_requests" DROP CONSTRAINT "git_push_requests_error_class_check", ADD CONSTRAINT "git_push_requests_error_class_check" CHECK ("error_class" IS NULL OR ("state" = 'failed' AND "error_class" IN ('transient', 'permanent', 'conflict')));--> statement-breakpoint
ALTER TABLE "result_reviews" DROP CONSTRAINT "result_reviews_exact_actor_check", ADD CONSTRAINT "result_reviews_exact_actor_check" CHECK ((
        "decision" IN ('provider_merge', 'provider_close')
        AND (
          (
            "actor_user_id" IS NULL
            AND "goalie_agent_id" IS NULL
            AND (
              ("decision" = 'provider_merge' AND "provider_event_receipt_id" IS NOT NULL)
              OR ("decision" = 'provider_close' AND "provider_event_receipt_id" IS NOT NULL)
            )
            AND "ingress" = 'git_webhook'
          ) OR (
            "decision" = 'provider_merge'
            AND
            "provider_event_receipt_id" IS NULL
            AND (("actor_user_id" IS NOT NULL)::int + ("goalie_agent_id" IS NOT NULL)::int = 1)
          )
        )
      ) OR (
        "decision" = 'accept'
        AND (("actor_user_id" IS NOT NULL)::int + ("goalie_agent_id" IS NOT NULL)::int <= 1)
      ) OR (
        "decision" IN ('member_completion', 'member_override')
        AND "actor_user_id" IS NOT NULL
        AND "goalie_agent_id" IS NULL
        AND "ingress" = 'browser'
      ) OR (
        "decision" = 'changes_requested'
        AND "ingress" IN ('git_webhook', 'effect_callback')
        AND "actor_user_id" IS NULL
        AND "goalie_agent_id" IS NULL
      ) OR (
        "decision" NOT IN ('provider_merge', 'provider_close', 'accept', 'member_completion', 'member_override')
        AND (("actor_user_id" IS NOT NULL)::int + ("goalie_agent_id" IS NOT NULL)::int = 1)
      ));