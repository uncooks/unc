CREATE TABLE "provider_event_receipts" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"provider" text NOT NULL,
	"delivery_id" text NOT NULL,
	"payload_hash" char(64) NOT NULL,
	"event_kind" text NOT NULL,
	"subject_kind" text NOT NULL,
	"provider_subject_id" text NOT NULL,
	"provider_subject_number" integer,
	"task_id" text,
	"result_publication_id" text,
	"event_payload" jsonb NOT NULL,
	"ingress_lifecycle_subject_kind" text,
	"ingress_lifecycle_event_id" text,
	"resolution" text DEFAULT 'pending' NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "provider_event_receipts_project_provider_delivery_event_uidx" UNIQUE("project_id","provider","delivery_id","event_kind"),
	CONSTRAINT "provider_event_receipts_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "provider_event_receipts_review_binding_uidx" UNIQUE("project_id","task_id","result_publication_id","event_kind","id"),
	CONSTRAINT "provider_event_receipts_payload_shape_check" CHECK (jsonb_typeof("event_payload") = 'object'),
	CONSTRAINT "provider_event_receipts_binding_shape_check" CHECK ("result_publication_id" IS NULL OR "task_id" IS NOT NULL),
	CONSTRAINT "provider_event_receipts_ingress_shape_check" CHECK (("ingress_lifecycle_event_id" IS NULL) = ("ingress_lifecycle_subject_kind" IS NULL)
        AND ("ingress_lifecycle_subject_kind" IS NULL OR "ingress_lifecycle_subject_kind" = 'task')
        AND ("resolution" <> 'matched' OR "ingress_lifecycle_event_id" IS NOT NULL)),
	CONSTRAINT "provider_event_receipts_resolution_shape_check" CHECK (("resolution" = 'pending') = ("resolved_at" IS NULL)
        AND ("result_publication_id" IS NOT NULL) = ("resolution" = 'matched')),
	CONSTRAINT "provider_event_receipts_resolution_check" CHECK ("resolution" IN ('pending', 'matched', 'unmatched', 'ignored', 'conflicted'))
);
--> statement-breakpoint
CREATE TABLE "result_attempt_publications" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"result_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"primary_item_id" text NOT NULL,
	"provider" text NOT NULL,
	"provider_pull_request_id" text NOT NULL,
	"provider_pull_request_number" integer NOT NULL,
	"provider_pull_request_url" text NOT NULL,
	"base_branch" text NOT NULL,
	"head_branch" text NOT NULL,
	"submitted_head_sha" text NOT NULL,
	"publication_command_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "result_attempt_publications_attempt_item_uidx" UNIQUE("attempt_id","primary_item_id"),
	CONSTRAINT "result_attempt_publications_task_command_uidx" UNIQUE("task_id","publication_command_id"),
	CONSTRAINT "result_attempt_publications_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "result_attempt_publications_project_task_id_uidx" UNIQUE("project_id","task_id","id"),
	CONSTRAINT "result_attempt_publications_review_binding_uidx" UNIQUE("project_id","task_id","result_id","attempt_id","primary_item_id","id"),
	CONSTRAINT "result_attempt_publications_provider_check" CHECK ("provider" IN ('github', 'gitlab')),
	CONSTRAINT "result_attempt_publications_pr_number_check" CHECK ("provider_pull_request_number" > 0),
	CONSTRAINT "result_attempt_publications_head_sha_check" CHECK ("submitted_head_sha" ~* '^[0-9a-f]{7,64}$'),
	CONSTRAINT "result_attempt_publications_text_shape_check" CHECK (length(btrim("provider_pull_request_id")) > 0
        AND length(btrim("provider_pull_request_url")) > 0
        AND length(btrim("base_branch")) > 0
        AND length(btrim("head_branch")) > 0
        AND length(btrim("publication_command_id")) > 0)
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "last_lifecycle_event_id" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "projection_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "lifecycle_subject_kind" text;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "lifecycle_task_id" text;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "lifecycle_agent_id" integer;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "previous_lifecycle_event_id" text;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD COLUMN "provider_event_receipt_id" text;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD COLUMN "provider_event_kind" text;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD COLUMN "result_publication_id" text;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "origin_key" text;--> statement-breakpoint
ALTER TABLE "task_followup_cycle_owners" ADD COLUMN "closed_event_id" text;--> statement-breakpoint
ALTER TABLE "task_initial_assignment_intents" ADD COLUMN "source_event_id" text;--> statement-breakpoint
ALTER TABLE "task_states" ADD COLUMN "last_lifecycle_event_id" text;--> statement-breakpoint
ALTER TABLE "task_states" ADD COLUMN "last_lifecycle_subject_kind" text;--> statement-breakpoint
ALTER TABLE "task_states" ADD COLUMN "projection_updated_at" timestamp with time zone;--> statement-breakpoint
DROP INDEX "result_reviews_provider_merge_attempt_idx";--> statement-breakpoint
CREATE INDEX "result_reviews_provider_merge_attempt_idx" ON "result_reviews" ("attempt_id","id") WHERE "decision" IN ('provider_merge', 'provider_close');--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_lifecycle_task_event_uidx" UNIQUE("lifecycle_task_id","id");--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_lifecycle_agent_event_uidx" UNIQUE("lifecycle_task_id","lifecycle_agent_id","id");--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_lifecycle_kind_task_event_uidx" UNIQUE("lifecycle_subject_kind","lifecycle_task_id","id");--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_lifecycle_agent_id_event_uidx" UNIQUE("lifecycle_agent_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "events_task_lifecycle_successor_uidx" ON "events" ("lifecycle_task_id","previous_lifecycle_event_id") WHERE "lifecycle_subject_kind" = 'task' AND "previous_lifecycle_event_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "events_agent_lifecycle_successor_uidx" ON "events" ("lifecycle_task_id","lifecycle_agent_id","previous_lifecycle_event_id") WHERE "lifecycle_subject_kind" = 'agent' AND "previous_lifecycle_event_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "events_task_lifecycle_baseline_uidx" ON "events" ("lifecycle_task_id") WHERE "lifecycle_subject_kind" = 'task' AND "previous_lifecycle_event_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "events_agent_lifecycle_baseline_uidx" ON "events" ("lifecycle_task_id","lifecycle_agent_id") WHERE "lifecycle_subject_kind" = 'agent' AND "previous_lifecycle_event_id" IS NULL;--> statement-breakpoint
CREATE INDEX "provider_event_receipts_task_subject_received_idx" ON "provider_event_receipts" ("task_id","provider","provider_subject_id","received_at");--> statement-breakpoint
CREATE INDEX "result_attempt_publications_provider_pr_idx" ON "result_attempt_publications" ("project_id","provider","provider_pull_request_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "task_effects_task_origin_kind_target_uidx" ON "task_effects" ("task_id","origin_key","effect_kind","target") WHERE "origin_key" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_last_lifecycle_event_fkey" FOREIGN KEY ("task_id","id","last_lifecycle_event_id") REFERENCES "events"("lifecycle_task_id","lifecycle_agent_id","id");--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_previous_lifecycle_event_fkey" FOREIGN KEY ("lifecycle_subject_kind","lifecycle_task_id","previous_lifecycle_event_id") REFERENCES "events"("lifecycle_subject_kind","lifecycle_task_id","id");--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_previous_agent_lifecycle_event_fkey" FOREIGN KEY ("lifecycle_agent_id","previous_lifecycle_event_id") REFERENCES "events"("lifecycle_agent_id","id");--> statement-breakpoint
ALTER TABLE "provider_event_receipts" ADD CONSTRAINT "provider_event_receipts_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "provider_event_receipts" ADD CONSTRAINT "provider_event_receipts_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "provider_event_receipts" ADD CONSTRAINT "provider_event_receipts_publication_fkey" FOREIGN KEY ("project_id","task_id","result_publication_id") REFERENCES "result_attempt_publications"("project_id","task_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "provider_event_receipts" ADD CONSTRAINT "provider_event_receipts_ingress_event_fkey" FOREIGN KEY ("ingress_lifecycle_subject_kind","task_id","ingress_lifecycle_event_id") REFERENCES "events"("lifecycle_subject_kind","lifecycle_task_id","id");--> statement-breakpoint
ALTER TABLE "result_attempt_publications" ADD CONSTRAINT "result_attempt_publications_attempt_fkey" FOREIGN KEY ("project_id","task_id","result_id","attempt_id") REFERENCES "result_attempts"("project_id","task_id","result_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_attempt_publications" ADD CONSTRAINT "result_attempt_publications_primary_item_fkey" FOREIGN KEY ("attempt_id","primary_item_id") REFERENCES "result_items"("attempt_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_publication_fkey" FOREIGN KEY ("project_id","task_id","result_id","attempt_id","item_id","result_publication_id") REFERENCES "result_attempt_publications"("project_id","task_id","result_id","attempt_id","primary_item_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_provider_event_receipt_fkey" FOREIGN KEY ("project_id","task_id","result_publication_id","provider_event_kind","provider_event_receipt_id") REFERENCES "provider_event_receipts"("project_id","task_id","result_publication_id","event_kind","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_followup_cycle_owners" ADD CONSTRAINT "task_followup_cycle_owners_closed_event_fkey" FOREIGN KEY ("task_id","closed_event_id") REFERENCES "events"("lifecycle_task_id","id");--> statement-breakpoint
ALTER TABLE "task_initial_assignment_intents" ADD CONSTRAINT "task_initial_assignment_intents_source_event_fkey" FOREIGN KEY ("task_id","source_event_id") REFERENCES "events"("lifecycle_task_id","id");--> statement-breakpoint
ALTER TABLE "task_states" ADD CONSTRAINT "task_states_last_lifecycle_event_fkey" FOREIGN KEY ("last_lifecycle_subject_kind","task_id","last_lifecycle_event_id") REFERENCES "events"("lifecycle_subject_kind","lifecycle_task_id","id");--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_lifecycle_subject_shape_check" CHECK ((
        "lifecycle_subject_kind" IS NULL
        AND "lifecycle_task_id" IS NULL
        AND "lifecycle_agent_id" IS NULL
        AND "previous_lifecycle_event_id" IS NULL
      ) OR (
        "lifecycle_subject_kind" = 'task'
        AND "lifecycle_task_id" = "task_id"
        AND "lifecycle_agent_id" IS NULL
      ) OR (
        "lifecycle_subject_kind" = 'agent'
        AND "lifecycle_task_id" = "task_id"
        AND "lifecycle_agent_id" = "agent_id"
        AND "agent_id" IS NOT NULL
      ));--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_provider_event_binding_check" CHECK (("provider_event_receipt_id" IS NULL) = ("provider_event_kind" IS NULL)
        AND ("provider_event_receipt_id" IS NULL) = ("result_publication_id" IS NULL)
        AND ("provider_event_receipt_id" IS NULL OR (
          "provider_merge_observation_id" IS NULL
          AND "item_id" IS NOT NULL
        )));--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_provider_event_decision_check" CHECK ("provider_event_receipt_id" IS NULL OR (
        ("decision" = 'provider_merge' AND "provider_event_kind" = 'pull_request_merged')
        OR ("decision" = 'provider_close' AND "provider_event_kind" = 'pull_request_closed')
      ));--> statement-breakpoint
ALTER TABLE "task_states" ADD CONSTRAINT "task_states_lifecycle_cursor_shape_check" CHECK (("last_lifecycle_event_id" IS NULL AND "last_lifecycle_subject_kind" IS NULL)
        OR ("last_lifecycle_event_id" IS NOT NULL AND "last_lifecycle_subject_kind" = 'task'));--> statement-breakpoint
ALTER TABLE "result_attempts" DROP CONSTRAINT "result_attempts_state_check", ADD CONSTRAINT "result_attempts_state_check" CHECK ("state" IN ('submitted', 'accepted', 'changes_requested', 'invalidated', 'rejected', 'cancelled'));--> statement-breakpoint
ALTER TABLE "result_review_command_receipts" DROP CONSTRAINT "result_review_command_receipts_action_check", ADD CONSTRAINT "result_review_command_receipts_action_check" CHECK ("action" IS NULL OR "action" IN ('accept', 'changes_requested', 'member_completion', 'member_override', 'provider_merge', 'provider_close'));--> statement-breakpoint
ALTER TABLE "result_reviews" DROP CONSTRAINT "result_reviews_decision_check", ADD CONSTRAINT "result_reviews_decision_check" CHECK ("decision" IN ('accept', 'changes_requested', 'member_completion', 'member_override', 'provider_merge', 'provider_close'));--> statement-breakpoint
ALTER TABLE "result_reviews" DROP CONSTRAINT "result_reviews_actor_check", ADD CONSTRAINT "result_reviews_actor_check" CHECK ((
        "decision" IN ('provider_merge', 'provider_close')
        AND (
          (
            "actor_user_id" IS NULL
            AND "goalie_agent_id" IS NULL
            AND (
              ("decision" = 'provider_merge' AND ("provider_merge_observation_id" IS NOT NULL OR "provider_event_receipt_id" IS NOT NULL))
              OR ("decision" = 'provider_close' AND "provider_event_receipt_id" IS NOT NULL)
            )
            AND "ingress" = 'git_webhook'
          ) OR (
            "decision" = 'provider_merge'
            AND
            "provider_merge_observation_id" IS NULL
            AND "provider_event_receipt_id" IS NULL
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
        "decision" NOT IN ('provider_merge', 'provider_close', 'accept', 'member_completion', 'member_override')
        AND "provider_merge_observation_id" IS NULL
        AND (("actor_user_id" IS NOT NULL)::int + ("goalie_agent_id" IS NOT NULL)::int = 1)
      ));