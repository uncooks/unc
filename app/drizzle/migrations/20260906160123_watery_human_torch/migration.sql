ALTER TABLE "result_reviews" DROP CONSTRAINT "result_reviews_action_revision_fkey";--> statement-breakpoint
ALTER TABLE "result_reviews" DROP CONSTRAINT "result_reviews_submitted_revision_fkey";--> statement-breakpoint
ALTER TABLE "result_reviews" DROP CONSTRAINT "result_reviews_provider_merge_observation_fkey";--> statement-breakpoint
ALTER TABLE "task_effects" DROP CONSTRAINT "task_effects_transition_id_task_transitions_id_fkey";--> statement-breakpoint
ALTER TABLE "task_followup_cycle_owners" DROP CONSTRAINT "task_followup_cycle_owners_9UgxY32u589o_fkey";--> statement-breakpoint
ALTER TABLE "task_initial_assignment_intents" DROP CONSTRAINT "task_initial_assignment_intents_duNIih9IDxfh_fkey";--> statement-breakpoint
DROP TABLE "provider_merge_observations";--> statement-breakpoint
DROP TABLE "task_transitions";--> statement-breakpoint
ALTER TABLE "task_states" RENAME COLUMN "revision" TO "lifecycle_version";--> statement-breakpoint
ALTER TABLE "task_states" RENAME COLUMN "command_id" TO "lifecycle_command_key";--> statement-breakpoint
ALTER TABLE "task_initial_assignment_intents" DROP CONSTRAINT "task_initial_assignment_intents_transition_id_key";--> statement-breakpoint
ALTER TABLE "task_effects" DROP CONSTRAINT "task_effects_transition_kind_target_uidx";--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" DROP CONSTRAINT "inbound_provider_messages_queue_feedback_check";--> statement-breakpoint
ALTER TABLE "result_review_command_receipts" DROP CONSTRAINT "result_review_command_receipts_revision_check";--> statement-breakpoint
ALTER TABLE "result_review_command_receipts" DROP CONSTRAINT "result_review_command_receipts_shape_check";--> statement-breakpoint
ALTER TABLE "result_reviews" DROP CONSTRAINT "result_reviews_actor_check";--> statement-breakpoint
ALTER TABLE "result_reviews" DROP CONSTRAINT "result_reviews_action_revision_check";--> statement-breakpoint
ALTER TABLE "result_reviews" DROP CONSTRAINT "result_reviews_submitted_revision_check";--> statement-breakpoint
ALTER TABLE "result_reviews" DROP CONSTRAINT "result_reviews_provider_event_binding_check";--> statement-breakpoint
ALTER TABLE "slack_task_notifications" DROP CONSTRAINT "slack_task_notifications_source_fence_check";--> statement-breakpoint
ALTER TABLE "task_states" DROP CONSTRAINT "task_states_live_transition_command_check";--> statement-breakpoint
ALTER TABLE "result_member_merge_commands" DROP CONSTRAINT "result_member_merge_commands_revision_check";--> statement-breakpoint
ALTER TABLE "task_followup_cycle_owners" DROP CONSTRAINT "task_followup_cycle_owners_closed_owner_check";--> statement-breakpoint
ALTER TABLE "task_initial_assignment_intents" DROP CONSTRAINT "task_initial_assignment_intents_source_check";--> statement-breakpoint
ALTER TABLE "task_scheduler_claims" DROP CONSTRAINT "task_scheduler_claims_revision_check";--> statement-breakpoint
ALTER TABLE "task_states" RENAME CONSTRAINT "task_states_revision_check" TO "task_states_lifecycle_version_check";--> statement-breakpoint
ALTER TABLE "task_states" DROP COLUMN "transition_id";--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" DROP COLUMN "queue_feedback_task_revision";--> statement-breakpoint
ALTER TABLE "result_member_merge_commands" DROP COLUMN "expected_revision";--> statement-breakpoint
ALTER TABLE "result_review_command_receipts" DROP COLUMN "expected_revision";--> statement-breakpoint
ALTER TABLE "result_reviews" DROP COLUMN "action_revision";--> statement-breakpoint
ALTER TABLE "result_reviews" DROP COLUMN "submitted_revision";--> statement-breakpoint
ALTER TABLE "result_reviews" DROP COLUMN "provider_merge_observation_id";--> statement-breakpoint
ALTER TABLE "slack_task_notifications" DROP COLUMN "source_task_revision";--> statement-breakpoint
ALTER TABLE "task_effects" DROP COLUMN "transition_id";--> statement-breakpoint
ALTER TABLE "task_effects" DROP COLUMN "origin_revision";--> statement-breakpoint
ALTER TABLE "task_followup_cycle_owners" DROP COLUMN "closed_transition_id";--> statement-breakpoint
ALTER TABLE "task_initial_assignment_intents" DROP COLUMN "transition_id";--> statement-breakpoint
ALTER TABLE "task_scheduler_claims" DROP COLUMN "expected_revision";--> statement-breakpoint
ALTER TABLE "task_effects" ALTER COLUMN "origin_key" SET DEFAULT 'effect:' || gen_random_uuid();--> statement-breakpoint
ALTER TABLE "task_effects" ALTER COLUMN "origin_key" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "task_followup_cycle_owners" ALTER COLUMN "closed_event_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "task_followup_cycle_owners" ALTER COLUMN "reopened_event_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "task_initial_assignment_intents" ALTER COLUMN "source_event_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "task_states" ALTER COLUMN "last_lifecycle_event_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "task_states" ALTER COLUMN "last_lifecycle_subject_kind" SET NOT NULL;--> statement-breakpoint
DROP INDEX "task_effects_task_origin_kind_target_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "task_effects_task_origin_kind_target_uidx" ON "task_effects" ("task_id","origin_key","effect_kind","target");--> statement-breakpoint
ALTER TABLE "task_initial_assignment_intents" ADD CONSTRAINT "task_initial_assignment_intents_source_event_id_key" UNIQUE("source_event_id");--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD CONSTRAINT "inbound_provider_messages_queue_feedback_owner_check" CHECK ("queue_feedback_state" IS NULL OR (
        "queue_feedback_state" IN ('pending', 'queued', 'not_needed', 'cancelled')
        AND (
          "queue_feedback_state" NOT IN ('pending', 'queued')
          OR ("queue_feedback_card_change_seq" IS NOT NULL AND "queue_feedback_card_change_seq" > 0)
          OR "queue_feedback_task_cycle" IS NOT NULL
        )
      ));--> statement-breakpoint
ALTER TABLE "result_review_command_receipts" ADD CONSTRAINT "result_review_command_receipts_final_shape_check" CHECK ((
        "state" = 'pending'
        AND "project_id" IS NOT NULL
        AND "authority_task_id" IS NOT NULL
        AND "actor_key" IS NOT NULL
        AND "target_task_id" IS NOT NULL
        AND "result_id" IS NOT NULL
        AND "attempt_id" IS NOT NULL
        AND "action" IS NOT NULL
        AND "payload_hash" IS NOT NULL
        AND "review_id" IS NULL
        AND "committed_at" IS NULL
        AND "conflict_count" IS NULL
        AND "conflict_fingerprint" IS NULL
      ) OR (
        "state" = 'committed'
        AND "project_id" IS NOT NULL
        AND "authority_task_id" IS NOT NULL
        AND "actor_key" IS NOT NULL
        AND "target_task_id" IS NOT NULL
        AND "result_id" IS NOT NULL
        AND "attempt_id" IS NOT NULL
        AND "action" IS NOT NULL
        AND "payload_hash" IS NOT NULL
        AND "review_id" IS NOT NULL
        AND "committed_at" IS NOT NULL
        AND "conflict_count" IS NULL
        AND "conflict_fingerprint" IS NULL
      ) OR (
        "state" = 'conflicted'
        AND "target_task_id" IS NULL
        AND "result_id" IS NULL
        AND "attempt_id" IS NULL
        AND "action" IS NULL
        AND "expected_cycle" IS NULL
        AND "merge_sha" IS NULL
        AND "accepted_head_sha" IS NULL
        AND "payload_hash" IS NULL
        AND "review_id" IS NULL
        AND "committed_at" IS NOT NULL
        AND "conflict_count" >= 2
        AND "conflict_fingerprint" IS NOT NULL
        AND (
          "authority_kind" = 'goal_actor'
          OR (
            "project_id" IS NOT NULL
            AND "authority_task_id" IS NOT NULL
            AND "actor_key" IS NOT NULL
          )
        )
      ));--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_exact_actor_check" CHECK ((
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
        "decision" NOT IN ('provider_merge', 'provider_close', 'accept', 'member_completion', 'member_override')
        AND (("actor_user_id" IS NOT NULL)::int + ("goalie_agent_id" IS NOT NULL)::int = 1)
      ));--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_provider_receipt_binding_check" CHECK (("provider_event_receipt_id" IS NULL) = ("provider_event_kind" IS NULL)
        AND ("provider_event_receipt_id" IS NULL) = ("result_publication_id" IS NULL)
        AND ("provider_event_receipt_id" IS NULL OR (
          "item_id" IS NOT NULL
        )));--> statement-breakpoint
ALTER TABLE "slack_task_notifications" ADD CONSTRAINT "slack_task_notifications_source_card_cycle_check" CHECK (("source_task_cycle" IS NULL OR "source_task_cycle" > 0) AND ("source_card_change_seq" IS NULL OR "source_card_change_seq" > 0));--> statement-breakpoint
ALTER TABLE "task_states" DROP CONSTRAINT "task_states_lifecycle_version_check", ADD CONSTRAINT "task_states_lifecycle_version_check" CHECK ("lifecycle_version" >= 1);--> statement-breakpoint
ALTER TABLE "task_states" DROP CONSTRAINT "task_states_lifecycle_cursor_shape_check", ADD CONSTRAINT "task_states_lifecycle_cursor_shape_check" CHECK ("last_lifecycle_subject_kind" = 'task');