CREATE TABLE "document_bindings" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"document_id" text NOT NULL,
	"account_integration_id" text NOT NULL,
	"integration_entity_id" text NOT NULL,
	"project_integration_id" text NOT NULL,
	"state" text DEFAULT 'live' NOT NULL,
	"current_observation_id" text,
	"creation_provenance" text NOT NULL,
	"lifecycle_revision" integer DEFAULT 0 NOT NULL,
	"binding_revision" integer DEFAULT 0 NOT NULL,
	"created_by_user_id" text,
	"removed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_bindings_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "document_bindings_project_id_document_uidx" UNIQUE("project_id","id","document_id"),
	CONSTRAINT "document_bindings_state_check" CHECK ("state" IN ('live', 'removed')),
	CONSTRAINT "document_bindings_removed_check" CHECK (("state" = 'removed') = ("removed_at" IS NOT NULL)),
	CONSTRAINT "document_bindings_lifecycle_revision_check" CHECK ("lifecycle_revision" >= 0),
	CONSTRAINT "document_bindings_binding_revision_check" CHECK ("binding_revision" >= 0)
);
--> statement-breakpoint
CREATE TABLE "document_observations" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"binding_id" text NOT NULL,
	"document_id" text NOT NULL,
	"document_revision_id" text NOT NULL,
	"provider_revision_token" text,
	"provider_content_hash" text,
	"cause" text NOT NULL,
	"provider_actor_external_id" text,
	"mapped_user_id" text,
	"observed_at" timestamp with time zone NOT NULL,
	"verified_current_at" timestamp with time zone,
	"availability" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_observations_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "document_observations_binding_id_uidx" UNIQUE("project_id","binding_id","document_id","id"),
	CONSTRAINT "document_observations_availability_check" CHECK ("availability" IN ('available', 'unavailable', 'removed'))
);
--> statement-breakpoint
CREATE TABLE "document_revisions" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"document_id" text NOT NULL,
	"version" integer NOT NULL,
	"canonical_markdown" text,
	"content_hash" text NOT NULL,
	"title" text NOT NULL,
	"actor_user_id" text,
	"actor_agent_id" integer,
	"acting_task_id" text,
	"rationale" text NOT NULL,
	"source_kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_revisions_document_version_uidx" UNIQUE("document_id","version"),
	CONSTRAINT "document_revisions_document_id_uidx" UNIQUE("document_id","id"),
	CONSTRAINT "document_revisions_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "document_revisions_version_check" CHECK ("version" > 0),
	CONSTRAINT "document_revisions_source_kind_check" CHECK ("source_kind" IN ('backfill', 'agent', 'user', 'provider'))
);
--> statement-breakpoint
CREATE TABLE "integration_action_receipts" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"account_integration_id" text NOT NULL,
	"project_integration_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"authorizing_user_id" text NOT NULL,
	"task_id" text NOT NULL,
	"provider_operation" text NOT NULL,
	"target" text NOT NULL,
	"prepared_payload_hash" char(64) NOT NULL,
	"confirmed_provider_identity" text,
	"resulting_observation_id" text,
	"state" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_at" timestamp with time zone,
	CONSTRAINT "integration_action_receipts_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "integration_action_receipts_idempotency_uidx" UNIQUE("project_integration_id","idempotency_key"),
	CONSTRAINT "integration_action_receipts_state_check" CHECK ("state" IN ('ambiguous', 'confirmed')),
	CONSTRAINT "integration_action_receipts_confirmation_check" CHECK (("state" = 'confirmed') = ("confirmed_provider_identity" IS NOT NULL AND "confirmed_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "integration_entities" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"account_integration_id" text NOT NULL,
	"entity_kind" text NOT NULL,
	"external_id" text NOT NULL,
	"availability" text DEFAULT 'available' NOT NULL,
	"removed_at" timestamp with time zone,
	"cached_display_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "integration_entities_integration_key_uidx" UNIQUE("account_integration_id","entity_kind","external_id"),
	CONSTRAINT "integration_entities_account_integration_id_uidx" UNIQUE("account_id","account_integration_id","id"),
	CONSTRAINT "integration_entities_kind_check" CHECK (length("entity_kind") > 0),
	CONSTRAINT "integration_entities_external_id_check" CHECK (length("external_id") > 0),
	CONSTRAINT "integration_entities_availability_check" CHECK ("availability" IN ('available', 'unavailable', 'removed')),
	CONSTRAINT "integration_entities_removed_check" CHECK (("availability" = 'removed') = ("removed_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "integration_result_reports" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"project_integration_id" text NOT NULL,
	"frozen_task_ref" text NOT NULL,
	"frozen_task_title" text NOT NULL,
	"provider_reply_coordinates" jsonb NOT NULL,
	"binding_revision" integer NOT NULL,
	"access_revision" integer NOT NULL,
	"report_kind" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"predecessor_report_id" text,
	"coalesced_into_report_id" text,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"provider_message_identity" text,
	"sanitized_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "integration_result_reports_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "integration_result_reports_destination_uidx" UNIQUE("attempt_id","project_integration_id","frozen_task_ref","provider_reply_coordinates","report_kind"),
	CONSTRAINT "integration_result_reports_dedupe_uidx" UNIQUE("project_integration_id","dedupe_key"),
	CONSTRAINT "integration_result_reports_state_check" CHECK ("state" IN ('pending', 'leased', 'sent', 'failed', 'coalesced')),
	CONSTRAINT "integration_result_reports_attempts_check" CHECK ("attempts" >= 0),
	CONSTRAINT "integration_result_reports_lease_check" CHECK (("lease_token" IS NULL) = ("lease_expires_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "result_attempts" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"result_id" text NOT NULL,
	"attempt_number" integer NOT NULL,
	"coordinator_agent_id" integer,
	"command_id" text NOT NULL,
	"summary" text NOT NULL,
	"structured_result" jsonb,
	"api_schema_hash" char(64),
	"request_hash" char(64) NOT NULL,
	"state" text DEFAULT 'submitted' NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "result_attempts_result_number_uidx" UNIQUE("result_id","attempt_number"),
	CONSTRAINT "result_attempts_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "result_attempts_result_id_uidx" UNIQUE("result_id","id"),
	CONSTRAINT "result_attempts_project_task_result_id_uidx" UNIQUE("project_id","task_id","result_id","id"),
	CONSTRAINT "result_attempts_task_command_uidx" UNIQUE("task_id","command_id"),
	CONSTRAINT "result_attempts_number_check" CHECK ("attempt_number" >= 1),
	CONSTRAINT "result_attempts_state_check" CHECK ("state" IN ('submitted', 'accepted', 'changes_requested', 'cancelled')),
	CONSTRAINT "result_attempts_structured_schema_check" CHECK (("structured_result" IS NULL) = ("api_schema_hash" IS NULL)),
	CONSTRAINT "result_attempts_summary_check" CHECK (length(btrim("summary")) > 0)
);
--> statement-breakpoint
CREATE TABLE "result_command_receipts" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"command_id" text NOT NULL,
	"canonical_request_hash" char(64) NOT NULL,
	"result_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"response_identity" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "result_command_receipts_task_command_uidx" UNIQUE("task_id","command_id")
);
--> statement-breakpoint
CREATE TABLE "result_items" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"position" integer NOT NULL,
	"registered_type" text NOT NULL,
	"role" text NOT NULL,
	"title" text NOT NULL,
	"display_metadata" jsonb NOT NULL,
	"snapshot_source_task_id" text,
	"snapshot_branch" text,
	"snapshot_head_sha" text,
	"snapshot_provider" text,
	"snapshot_pr_number" integer,
	"snapshot_pr_url" text,
	"snapshot_merge_commit_sha" text,
	"snapshot_provider_receipt" jsonb,
	"document_id" text,
	"document_revision_id" text,
	"provider_observation_id" text,
	"artifact_task_id" text,
	"artifact_id" text,
	"direct_task_id" text,
	"accepted_result_id" text,
	"accepted_result_state" text,
	"action_receipt_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "result_items_attempt_position_uidx" UNIQUE("attempt_id","position"),
	CONSTRAINT "result_items_attempt_id_uidx" UNIQUE("attempt_id","id"),
	CONSTRAINT "result_items_position_check" CHECK ("position" >= 0),
	CONSTRAINT "result_items_type_check" CHECK ("registered_type" IN ('repository_snapshot', 'goal_child_snapshot', 'document_revision', 'provider_observation', 'artifact', 'task', 'related_result', 'action_receipt')),
	CONSTRAINT "result_items_role_check" CHECK ("role" IN ('primary', 'supporting', 'context', 'receipt')),
	CONSTRAINT "result_items_exactly_one_source_check" CHECK (("snapshot_source_task_id" IS NOT NULL)::int
        + ("document_revision_id" IS NOT NULL)::int
        + ("provider_observation_id" IS NOT NULL)::int
        + ("artifact_id" IS NOT NULL)::int
        + ("direct_task_id" IS NOT NULL)::int
        + ("accepted_result_id" IS NOT NULL)::int
        + ("action_receipt_id" IS NOT NULL)::int = 1),
	CONSTRAINT "result_items_source_shape_check" CHECK (("registered_type" IN ('repository_snapshot', 'goal_child_snapshot')
          AND "snapshot_source_task_id" IS NOT NULL AND "snapshot_branch" IS NOT NULL AND "snapshot_head_sha" IS NOT NULL)
        OR ("registered_type" = 'document_revision' AND "document_id" IS NOT NULL AND "document_revision_id" IS NOT NULL)
        OR ("registered_type" = 'provider_observation' AND "provider_observation_id" IS NOT NULL)
        OR ("registered_type" = 'artifact' AND "artifact_task_id" IS NOT NULL AND "artifact_id" IS NOT NULL)
        OR ("registered_type" = 'task' AND "direct_task_id" IS NOT NULL)
        OR ("registered_type" = 'related_result' AND "accepted_result_id" IS NOT NULL AND "accepted_result_state" = 'accepted')
        OR ("registered_type" = 'action_receipt' AND "action_receipt_id" IS NOT NULL)),
	CONSTRAINT "result_items_source_auxiliary_shape_check" CHECK (("registered_type" IN ('repository_snapshot', 'goal_child_snapshot'))
          = ("snapshot_branch" IS NOT NULL OR "snapshot_head_sha" IS NOT NULL OR "snapshot_provider" IS NOT NULL
            OR "snapshot_pr_number" IS NOT NULL OR "snapshot_pr_url" IS NOT NULL
            OR "snapshot_merge_commit_sha" IS NOT NULL OR "snapshot_provider_receipt" IS NOT NULL)
        AND ("registered_type" = 'document_revision') = ("document_id" IS NOT NULL)
        AND ("registered_type" = 'artifact') = ("artifact_task_id" IS NOT NULL)),
	CONSTRAINT "result_items_accepted_result_state_check" CHECK (("accepted_result_id" IS NULL) = ("accepted_result_state" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "result_reviews" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"result_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"item_id" text,
	"decision" text NOT NULL,
	"actor_user_id" text,
	"goalie_agent_id" integer,
	"ingress" text NOT NULL,
	"action_revision" integer NOT NULL,
	"submitted_revision" integer NOT NULL,
	"provider_observation_id" text,
	"feedback" text,
	"owning_goal_task_id" text,
	"goal_merge_sha" text,
	"command_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "result_reviews_attempt_command_uidx" UNIQUE("attempt_id","command_id"),
	CONSTRAINT "result_reviews_decision_check" CHECK ("decision" IN ('accept', 'changes_requested', 'member_override', 'provider_merge')),
	CONSTRAINT "result_reviews_actor_check" CHECK (("actor_user_id" IS NOT NULL)::int + ("goalie_agent_id" IS NOT NULL)::int = 1),
	CONSTRAINT "result_reviews_action_revision_check" CHECK ("action_revision" >= 1),
	CONSTRAINT "result_reviews_submitted_revision_check" CHECK ("submitted_revision" >= 1)
);
--> statement-breakpoint
CREATE TABLE "result_validation_links" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"result_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"validation_id" text NOT NULL CONSTRAINT "result_validation_links_validation_uidx" UNIQUE,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "result_validation_links_attempt_validation_uidx" UNIQUE("attempt_id","validation_id")
);
--> statement-breakpoint
CREATE TABLE "slack_installation_secrets" (
	"account_integration_id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"provider" "integration_provider" DEFAULT 'slack'::"integration_provider" NOT NULL,
	"external_workspace_id" text NOT NULL,
	"external_workspace_name" text,
	"bot_token" text NOT NULL,
	"signing_secret" text NOT NULL,
	"bot_user_id" text NOT NULL,
	"app_id" text,
	"self_serve_claim_enabled" boolean NOT NULL,
	"default_project_id" text,
	"rate_limited_at" timestamp with time zone,
	"rate_limited_minute" integer,
	"last_inbound_event_at" timestamp with time zone,
	"last_inbound_event_type" text,
	"last_inbound_event_channel_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_installation_secrets_provider_check" CHECK ("provider" = 'slack')
);
--> statement-breakpoint
CREATE TABLE "slack_project_binding_settings" (
	"project_integration_id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_notifications_enabled" boolean NOT NULL,
	"dm_personal_runtime" boolean NOT NULL,
	"roster_scan_state" text NOT NULL,
	"roster_scan_started_at" timestamp with time zone,
	"roster_scan_completed_at" timestamp with time zone,
	"roster_scan_error" text,
	"roster_scan_truncated" boolean NOT NULL,
	"roster_warnings_overflow" integer NOT NULL,
	"roster_warnings" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_project_binding_settings_roster_state_check" CHECK ("roster_scan_state" IN ('pending', 'running', 'done', 'error')),
	CONSTRAINT "slack_project_binding_settings_roster_overflow_check" CHECK ("roster_warnings_overflow" >= 0)
);
--> statement-breakpoint
CREATE TABLE "task_document_attachments" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"document_id" text NOT NULL,
	"task_id" text NOT NULL,
	"role" text NOT NULL,
	"consumed_revision_id" text NOT NULL,
	"agent_access" text DEFAULT 'read' NOT NULL,
	"granted_by_user_id" text,
	"granted_by_agent_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_document_attachments_task_document_uidx" UNIQUE("task_id","document_id"),
	CONSTRAINT "task_document_attachments_role_check" CHECK ("role" IN ('reference', 'dependency')),
	CONSTRAINT "task_document_attachments_agent_access_check" CHECK ("agent_access" IN ('read', 'edit')),
	CONSTRAINT "task_document_attachments_grant_actor_check" CHECK (("granted_by_user_id" IS NOT NULL)::int + ("granted_by_agent_id" IS NOT NULL)::int = 1)
);
--> statement-breakpoint
CREATE TABLE "task_results" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"cycle" integer NOT NULL,
	"sequence" integer NOT NULL,
	"current_attempt_id" text,
	"state" text DEFAULT 'open' NOT NULL,
	"acceptance_actor_kind" text,
	"acceptance_actor_id" text,
	"acceptance_cause" text,
	"accepted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_results_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "task_results_project_id_state_uidx" UNIQUE("project_id","id","state"),
	CONSTRAINT "task_results_project_task_id_uidx" UNIQUE("project_id","task_id","id"),
	CONSTRAINT "task_results_task_sequence_uidx" UNIQUE("task_id","sequence"),
	CONSTRAINT "task_results_cycle_check" CHECK ("cycle" >= 1),
	CONSTRAINT "task_results_sequence_check" CHECK ("sequence" >= 1),
	CONSTRAINT "task_results_state_check" CHECK ("state" IN ('open', 'accepted', 'cancelled')),
	CONSTRAINT "task_results_acceptance_cause_check" CHECK ("acceptance_cause" IS NULL OR "acceptance_cause" IN ('historical_success', 'provider_merge', 'member_acceptance', 'member_override', 'goalie_acceptance')),
	CONSTRAINT "task_results_acceptance_check" CHECK (("state" = 'accepted') = ("acceptance_cause" IS NOT NULL)
        AND ("state" = 'accepted') = ("accepted_at" IS NOT NULL)
        AND ("state" = 'accepted' OR ("acceptance_actor_kind" IS NULL AND "acceptance_actor_id" IS NULL))),
	CONSTRAINT "task_results_acceptance_actor_check" CHECK (("acceptance_actor_kind" IS NULL) = ("acceptance_actor_id" IS NULL)),
	CONSTRAINT "task_results_acceptance_actor_kind_check" CHECK ("acceptance_actor_kind" IS NULL OR "acceptance_actor_kind" IN ('user', 'agent')),
	CONSTRAINT "task_results_acceptance_authority_check" CHECK (CASE
        WHEN "state" <> 'accepted'
          THEN "acceptance_actor_kind" IS NULL AND "acceptance_actor_id" IS NULL
        WHEN "acceptance_cause" IN ('historical_success', 'provider_merge')
          THEN "acceptance_actor_kind" IS NULL AND "acceptance_actor_id" IS NULL
        WHEN "acceptance_cause" IN ('member_acceptance', 'member_override')
          THEN "acceptance_actor_kind" = 'user' AND "acceptance_actor_id" IS NOT NULL
        WHEN "acceptance_cause" = 'goalie_acceptance'
          THEN "acceptance_actor_kind" = 'agent' AND "acceptance_actor_id" IS NOT NULL
        ELSE true
      END)
);
--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "placement" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "source_task_id" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "source_task_wire" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "source_task_title" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "current_revision_id" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "retention_state" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "delivery_code" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "result_requirement" text;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_project_id_uidx" UNIQUE("project_id","id");--> statement-breakpoint
ALTER TABLE "project_integrations" ADD CONSTRAINT "project_integrations_account_project_integration_id_uidx" UNIQUE("account_id","project_id","account_integration_id","id");--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_task_id_uidx" UNIQUE("task_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "document_bindings_live_document_uidx" ON "document_bindings" ("document_id") WHERE "state" = 'live';--> statement-breakpoint
CREATE UNIQUE INDEX "document_bindings_live_entity_uidx" ON "document_bindings" ("integration_entity_id") WHERE "state" = 'live';--> statement-breakpoint
CREATE INDEX "document_observations_binding_observed_idx" ON "document_observations" ("binding_id","observed_at","id");--> statement-breakpoint
CREATE INDEX "document_revisions_project_document_idx" ON "document_revisions" ("project_id","document_id","version");--> statement-breakpoint
CREATE INDEX "documents_source_task_id_idx" ON "documents" ("source_task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_results_open_task_uidx" ON "task_results" ("task_id") WHERE "state" = 'open';--> statement-breakpoint
CREATE INDEX "task_results_task_cycle_idx" ON "task_results" ("task_id","cycle","sequence");--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_created_by_user_id_users_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_project_document_fkey" FOREIGN KEY ("project_id","document_id") REFERENCES "documents"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_integration_entity_fkey" FOREIGN KEY ("account_id","account_integration_id","integration_entity_id") REFERENCES "integration_entities"("account_id","account_integration_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_project_integration_fkey" FOREIGN KEY ("account_id","project_id","account_integration_id","project_integration_id") REFERENCES "project_integrations"("account_id","project_id","account_integration_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_current_observation_fkey" FOREIGN KEY ("project_id","id","document_id","current_observation_id") REFERENCES "document_observations"("project_id","binding_id","document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_observations" ADD CONSTRAINT "document_observations_mapped_user_id_users_id_fkey" FOREIGN KEY ("mapped_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_observations" ADD CONSTRAINT "document_observations_project_binding_fkey" FOREIGN KEY ("project_id","binding_id","document_id") REFERENCES "document_bindings"("project_id","id","document_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_observations" ADD CONSTRAINT "document_observations_revision_fkey" FOREIGN KEY ("document_id","document_revision_id") REFERENCES "document_revisions"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_revisions" ADD CONSTRAINT "document_revisions_actor_user_id_users_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_revisions" ADD CONSTRAINT "document_revisions_actor_agent_id_agents_id_fkey" FOREIGN KEY ("actor_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_revisions" ADD CONSTRAINT "document_revisions_acting_task_id_tasks_id_fkey" FOREIGN KEY ("acting_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_revisions" ADD CONSTRAINT "document_revisions_project_document_fkey" FOREIGN KEY ("project_id","document_id") REFERENCES "documents"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_source_task_id_tasks_id_fkey" FOREIGN KEY ("source_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_authorizing_user_id_users_id_fkey" FOREIGN KEY ("authorizing_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_project_integration_fkey" FOREIGN KEY ("account_id","project_id","account_integration_id","project_integration_id") REFERENCES "project_integrations"("account_id","project_id","account_integration_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_project_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_observation_fkey" FOREIGN KEY ("project_id","resulting_observation_id") REFERENCES "document_observations"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_entities" ADD CONSTRAINT "integration_entities_account_integration_fkey" FOREIGN KEY ("account_id","account_integration_id") REFERENCES "account_integrations"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_result_reports" ADD CONSTRAINT "integration_result_reports_predecessor_project_fkey" FOREIGN KEY ("project_id","predecessor_report_id") REFERENCES "integration_result_reports"("project_id","id");--> statement-breakpoint
ALTER TABLE "integration_result_reports" ADD CONSTRAINT "integration_result_reports_coalesced_into_project_fkey" FOREIGN KEY ("project_id","coalesced_into_report_id") REFERENCES "integration_result_reports"("project_id","id");--> statement-breakpoint
ALTER TABLE "integration_result_reports" ADD CONSTRAINT "integration_result_reports_attempt_fkey" FOREIGN KEY ("project_id","attempt_id") REFERENCES "result_attempts"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_result_reports" ADD CONSTRAINT "integration_result_reports_project_integration_fkey" FOREIGN KEY ("project_id","project_integration_id") REFERENCES "project_integrations"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_attempts" ADD CONSTRAINT "result_attempts_coordinator_agent_id_agents_id_fkey" FOREIGN KEY ("coordinator_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "result_attempts" ADD CONSTRAINT "result_attempts_project_task_result_fkey" FOREIGN KEY ("project_id","task_id","result_id") REFERENCES "task_results"("project_id","task_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_command_receipts" ADD CONSTRAINT "result_command_receipts_result_fkey" FOREIGN KEY ("project_id","task_id","result_id") REFERENCES "task_results"("project_id","task_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_command_receipts" ADD CONSTRAINT "result_command_receipts_attempt_fkey" FOREIGN KEY ("result_id","attempt_id") REFERENCES "result_attempts"("result_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_project_attempt_fkey" FOREIGN KEY ("project_id","attempt_id") REFERENCES "result_attempts"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_snapshot_task_fkey" FOREIGN KEY ("project_id","snapshot_source_task_id") REFERENCES "tasks"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_document_revision_fkey" FOREIGN KEY ("document_id","document_revision_id") REFERENCES "document_revisions"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_project_document_revision_fkey" FOREIGN KEY ("project_id","document_revision_id") REFERENCES "document_revisions"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_provider_observation_fkey" FOREIGN KEY ("project_id","provider_observation_id") REFERENCES "document_observations"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_artifact_fkey" FOREIGN KEY ("artifact_task_id","artifact_id") REFERENCES "artifacts"("task_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_artifact_task_fkey" FOREIGN KEY ("project_id","artifact_task_id") REFERENCES "tasks"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_direct_task_fkey" FOREIGN KEY ("project_id","direct_task_id") REFERENCES "tasks"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_accepted_result_state_fkey" FOREIGN KEY ("project_id","accepted_result_id","accepted_result_state") REFERENCES "task_results"("project_id","id","state") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_action_receipt_fkey" FOREIGN KEY ("project_id","action_receipt_id") REFERENCES "integration_action_receipts"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_actor_user_id_users_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_goalie_agent_id_agents_id_fkey" FOREIGN KEY ("goalie_agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_attempt_fkey" FOREIGN KEY ("project_id","task_id","result_id","attempt_id") REFERENCES "result_attempts"("project_id","task_id","result_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_item_fkey" FOREIGN KEY ("attempt_id","item_id") REFERENCES "result_items"("attempt_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_action_revision_fkey" FOREIGN KEY ("task_id","action_revision") REFERENCES "task_transitions"("task_id","revision") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_submitted_revision_fkey" FOREIGN KEY ("task_id","submitted_revision") REFERENCES "task_transitions"("task_id","revision") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_provider_observation_fkey" FOREIGN KEY ("project_id","provider_observation_id") REFERENCES "document_observations"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_owning_goal_task_fkey" FOREIGN KEY ("project_id","owning_goal_task_id") REFERENCES "tasks"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_validation_links" ADD CONSTRAINT "result_validation_links_attempt_fkey" FOREIGN KEY ("project_id","task_id","result_id","attempt_id") REFERENCES "result_attempts"("project_id","task_id","result_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_validation_links" ADD CONSTRAINT "result_validation_links_validation_fkey" FOREIGN KEY ("task_id","validation_id") REFERENCES "validations"("task_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "slack_installation_secrets" ADD CONSTRAINT "slack_installation_secrets_default_project_id_projects_id_fkey" FOREIGN KEY ("default_project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_installation_secrets" ADD CONSTRAINT "slack_installation_secrets_integration_fkey" FOREIGN KEY ("account_id","provider","account_integration_id") REFERENCES "account_integrations"("account_id","provider","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_project_binding_settings" ADD CONSTRAINT "slack_project_binding_settings_integration_fkey" FOREIGN KEY ("project_id","project_integration_id") REFERENCES "project_integrations"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD CONSTRAINT "task_document_attachments_granted_by_user_id_users_id_fkey" FOREIGN KEY ("granted_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD CONSTRAINT "task_document_attachments_granted_by_agent_id_agents_id_fkey" FOREIGN KEY ("granted_by_agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD CONSTRAINT "task_document_attachments_project_document_fkey" FOREIGN KEY ("project_id","document_id") REFERENCES "documents"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD CONSTRAINT "task_document_attachments_project_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD CONSTRAINT "task_document_attachments_revision_fkey" FOREIGN KEY ("document_id","consumed_revision_id") REFERENCES "document_revisions"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_results" ADD CONSTRAINT "task_results_project_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_results" ADD CONSTRAINT "task_results_current_attempt_fkey" FOREIGN KEY ("project_id","task_id","id","current_attempt_id") REFERENCES "result_attempts"("project_id","task_id","result_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_placement_check" CHECK ("placement" IS NULL OR "placement" IN ('task', 'library'));--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_retention_state_check" CHECK ("retention_state" IS NULL OR "retention_state" IN ('ordinary', 'pinned', 'released'));--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_delivery_code_check" CHECK ("delivery_code" IS NULL OR "delivery_code" IN ('required', 'not_required'));--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_result_requirement_check" CHECK ("result_requirement" IS NULL OR "result_requirement" IN ('required', 'optional'));