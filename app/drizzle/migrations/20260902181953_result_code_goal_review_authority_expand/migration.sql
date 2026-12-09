CREATE TABLE "goal_child_branch_heads" (
	"task_id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"coordinator_agent_id" integer NOT NULL,
	"execution_generation" integer NOT NULL,
	"branch" text NOT NULL,
	"head_sha" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "goal_child_branch_heads_project_task_uidx" UNIQUE("project_id","task_id"),
	CONSTRAINT "goal_child_branch_heads_generation_check" CHECK ("execution_generation" >= 0),
	CONSTRAINT "goal_child_branch_heads_revision_check" CHECK ("revision" >= 1),
	CONSTRAINT "goal_child_branch_heads_sha_check" CHECK ("head_sha" ~ '^[0-9a-f]{7,64}$')
);
--> statement-breakpoint
CREATE TABLE "provider_merge_observations" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"provider" text NOT NULL,
	"delivery_id" text NOT NULL,
	"pr_number" integer NOT NULL,
	"head_branch" text,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provider_merge_observations_project_id_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "provider_merge_observations_project_delivery_uidx" UNIQUE("project_id","delivery_id"),
	CONSTRAINT "provider_merge_observations_pr_number_check" CHECK ("pr_number" > 0)
);
--> statement-breakpoint
CREATE TABLE "result_review_command_receipts" (
	"id" text PRIMARY KEY,
	"project_id" text,
	"authority_kind" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"authority_task_id" text,
	"actor_key" text,
	"command_id" text NOT NULL,
	"target_task_id" text,
	"result_id" text,
	"attempt_id" text,
	"action" text,
	"expected_cycle" integer,
	"expected_revision" integer,
	"merge_sha" text,
	"accepted_head_sha" text,
	"payload_hash" char(64),
	"conflict_count" integer,
	"conflict_fingerprint" char(64),
	"review_id" text CONSTRAINT "result_review_command_receipts_review_uidx" UNIQUE,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"committed_at" timestamp with time zone,
	CONSTRAINT "result_review_command_receipts_authority_check" CHECK ("authority_kind" IN ('task_actor', 'goal_actor')),
	CONSTRAINT "result_review_command_receipts_action_check" CHECK ("action" IS NULL OR "action" IN ('accept', 'changes_requested', 'member_override', 'provider_merge')),
	CONSTRAINT "result_review_command_receipts_cycle_check" CHECK ("expected_cycle" IS NULL OR "expected_cycle" >= 1),
	CONSTRAINT "result_review_command_receipts_revision_check" CHECK ("expected_revision" IS NULL OR "expected_revision" >= 1),
	CONSTRAINT "result_review_command_receipts_state_check" CHECK ("state" IN ('pending', 'committed', 'conflicted')),
	CONSTRAINT "result_review_command_receipts_shape_check" CHECK ((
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
        AND "expected_revision" IS NULL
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
      ))
);
--> statement-breakpoint
ALTER TABLE "result_reviews" DROP CONSTRAINT "result_reviews_attempt_command_uidx";--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "goal_acceptance_freeze_token" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "goal_acceptance_freeze_stop_confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "result_attempts" ADD COLUMN "goal_review_notice_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD COLUMN "provider_merge_observation_id" text;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD COLUMN "accepted_head_sha" text;--> statement-breakpoint
CREATE INDEX "provider_merge_observations_task_pr_observed_idx" ON "provider_merge_observations" ("task_id","pr_number","observed_at");--> statement-breakpoint
ALTER TABLE "goal_child_branch_heads" ADD CONSTRAINT "goal_child_branch_heads_coordinator_agent_id_agents_id_fkey" FOREIGN KEY ("coordinator_agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "goal_child_branch_heads" ADD CONSTRAINT "goal_child_branch_heads_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_merge_observations" ADD CONSTRAINT "provider_merge_observations_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_review_command_receipts" ADD CONSTRAINT "result_review_command_receipts_review_id_result_reviews_id_fkey" FOREIGN KEY ("review_id") REFERENCES "result_reviews"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_review_command_receipts" ADD CONSTRAINT "result_review_command_receipts_authority_task_fkey" FOREIGN KEY ("project_id","authority_task_id") REFERENCES "tasks"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_review_command_receipts" ADD CONSTRAINT "result_review_command_receipts_attempt_fkey" FOREIGN KEY ("project_id","target_task_id","result_id","attempt_id") REFERENCES "result_attempts"("project_id","task_id","result_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_provider_merge_observation_fkey" FOREIGN KEY ("project_id","provider_merge_observation_id") REFERENCES "provider_merge_observations"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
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
        "decision" NOT IN ('provider_merge', 'accept')
        AND "provider_merge_observation_id" IS NULL
        AND (("actor_user_id" IS NOT NULL)::int + ("goalie_agent_id" IS NOT NULL)::int = 1)
      ));