-- Baseline prologue: DDL drizzle-kit does not model, hand-added ahead of the
-- generated statements. Narrow, documented exception to the no-hand-written-
-- migrations rule, carried forward from the pre-squash migrations 0040 and 0074.
--
-- pgvector backs the `vector(384)` columns and the HNSW ANN index below.
CREATE EXTENSION IF NOT EXISTS vector;--> statement-breakpoint
-- `unc_join_text` is baked into the `memories.description_vec` STORED generated
-- column, so it has to exist before that table is created. It MUST stay
-- LANGUAGE SQL IMMUTABLE: Postgres 17 marks the built-in array_to_string
-- STABLE, which would disqualify it from a STORED generated column. The
-- IMMUTABLE marker asserts more than the inner function claims, but for this
-- exact call shape — fixed ' ' delimiter, no NULL elements (terms is NOT NULL
-- DEFAULT '{}'), no locale dependency — the result is fully determined by the
-- input array. Safe by inspection.
--
-- Mirrored into the PGlite test bootstraps (tests/helpers/pglite-template.ts,
-- tests/helpers/postgres.ts) which build the schema with pushSchema instead of
-- running this file.
CREATE OR REPLACE FUNCTION unc_join_text(arr text[]) RETURNS text AS $$
  SELECT array_to_string(arr, ' ');
$$ LANGUAGE SQL IMMUTABLE;--> statement-breakpoint
CREATE TYPE "task_repeat_unit" AS ENUM('hour', 'day', 'week', 'month');--> statement-breakpoint
CREATE TYPE "validation_effort" AS ENUM('off', 'light', 'medium', 'full');--> statement-breakpoint
CREATE TYPE "validation_verdict" AS ENUM('PASS', 'FAIL');--> statement-breakpoint
CREATE TABLE "accounts" (
	"id" text PRIMARY KEY,
	"slug" text NOT NULL UNIQUE,
	"logo" text,
	"metadata" text,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_rules" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"content" text NOT NULL,
	"model_match" text DEFAULT '' NOT NULL,
	"audience_mask" integer NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"source_memory_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_rules_name_check" CHECK (char_length("name") BETWEEN 1 AND 200),
	CONSTRAINT "agent_rules_content_check" CHECK (char_length("content") BETWEEN 1 AND 65536),
	CONSTRAINT "agent_rules_model_match_check" CHECK (char_length("model_match") <= 255 AND "model_match" = btrim("model_match")),
	CONSTRAINT "agent_rules_audience_check" CHECK ("audience_mask" BETWEEN 1 AND 63),
	CONSTRAINT "agent_rules_position_check" CHECK ("position" BETWEEN 0 AND 2147483647)
);
--> statement-breakpoint
CREATE TABLE "agents" (
	"id" serial PRIMARY KEY,
	"task_id" text NOT NULL,
	"runtime_id" text,
	"role_id" text NOT NULL,
	"execution_repo" jsonb,
	"execution_project_id" text,
	"execution_generation" integer DEFAULT 0 NOT NULL,
	"validator_recycle_token" text,
	"validator_recycle_stop_confirmed_at" timestamp with time zone,
	"state" text NOT NULL,
	"agent_config" jsonb NOT NULL,
	"worktree_path" text NOT NULL,
	"branch_name" text NOT NULL,
	"wire_name" text NOT NULL,
	"instance_index" integer DEFAULT 1 NOT NULL,
	"pid" integer,
	"session_id" text,
	"turn_incarnation_id" text,
	"turn_epoch" bigint DEFAULT 0 NOT NULL,
	"prompt_snapshot" text,
	"prompt_snapshot_fingerprint" jsonb,
	"shutdown_requested_at" timestamp with time zone,
	"fork_cleanup_attempt_id" text,
	"dreaming_requested_at" timestamp with time zone,
	"intentional_stop_at" timestamp with time zone,
	"stop_reason" text,
	"dreaming_queued_at" timestamp with time zone,
	"last_dream_completed_at" timestamp with time zone,
	"restart_attempts" integer DEFAULT 0 NOT NULL,
	"restart_window_started_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source" text DEFAULT 'runtime' NOT NULL,
	"system_input_count" integer DEFAULT 0 NOT NULL,
	"error_type" text,
	"runtime_quota_reset_at" timestamp with time zone,
	"token_usage" jsonb,
	"stopped_at" timestamp with time zone,
	"last_spawn_at" timestamp with time zone,
	"session_started_at" timestamp with time zone,
	"dev_server_id" text,
	"dev_server_url" text,
	"playwright_sessions" jsonb,
	"running_ms" bigint DEFAULT 0 NOT NULL,
	"running_since" timestamp with time zone,
	"branch_status" jsonb,
	"resume_nudge_pending" boolean DEFAULT false NOT NULL,
	"commit_claim_nudge_sha" text,
	CONSTRAINT "agents_task_id_uidx" UNIQUE("task_id","id"),
	CONSTRAINT "agents_turn_epoch_check" CHECK ("turn_epoch" >= 0),
	CONSTRAINT "agents_prompt_snapshot_pair_check" CHECK (("prompt_snapshot" IS NULL) = ("prompt_snapshot_fingerprint" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "artifacts" (
	"id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"agent_id" integer,
	"type" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"seq" integer,
	"ref_data" jsonb NOT NULL,
	"pr_number" integer,
	"pr_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "artifacts_task_id_id_uidx" UNIQUE("task_id","id")
);
--> statement-breakpoint
CREATE TABLE "credential_accounts" (
	"id" text PRIMARY KEY,
	"issuer" text NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp with time zone,
	"refresh_token_expires_at" timestamp with time zone,
	"scope" text,
	"password" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dev_task_terminal_notifications" (
	"id" text PRIMARY KEY,
	"target_task_id" text NOT NULL,
	"source_task_id" text,
	"source_ref_id" text,
	"source_coordinator_agent_id" integer,
	"terminal_status" text,
	"progress_phase" text,
	"progress_notice_purpose" text,
	"slack_delivered_at" timestamp with time zone,
	"slack_dispatch_attempts" integer DEFAULT 0 NOT NULL,
	"slack_retry_started_at" timestamp with time zone,
	"slack_next_attempt_at" timestamp with time zone,
	"coordinator_delivered_at" timestamp with time zone,
	"coordinator_dispatched_at" timestamp with time zone,
	"coordinator_dispatch_attempts" integer DEFAULT 0 NOT NULL,
	"slack_undeliverable_reason" text,
	"coordinator_undeliverable_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dev_task_terminal_notifications_progress_phase_check" CHECK ("progress_phase" IS NULL OR "progress_phase" IN ('queued', 'started')),
	CONSTRAINT "dev_task_terminal_notifications_terminal_status_check" CHECK ("terminal_status" IS NULL OR "terminal_status" IN ('completed', 'cancelled', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "document_changelog" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"document_id" text,
	"document_id_snapshot" text NOT NULL,
	"document_seq" integer NOT NULL,
	"document_version" integer NOT NULL,
	"task_id" text,
	"agent_id" integer,
	"user_id" text,
	"action" text NOT NULL,
	"diff" jsonb NOT NULL,
	"rationale" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_changelog_version_check" CHECK ("document_version" > 0),
	CONSTRAINT "document_changelog_action_check" CHECK ("action" IN ('create', 'update', 'patch', 'delete'))
);
--> statement-breakpoint
CREATE TABLE "document_sections" (
	"id" text PRIMARY KEY,
	"document_id" text NOT NULL,
	"position" integer NOT NULL,
	"level" integer DEFAULT 2 NOT NULL,
	"heading" text DEFAULT '' NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"version" integer NOT NULL,
	"updated_by_agent_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"search_vec" tsvector GENERATED ALWAYS AS (setweight(to_tsvector('english', coalesce(heading, '')), 'A') || setweight(to_tsvector('english', coalesce(body, '')), 'B')) STORED
);
--> statement-breakpoint
CREATE TABLE "documents" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"seq" integer NOT NULL,
	"kind" text DEFAULT 'other' NOT NULL,
	"title" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by_agent_id" integer,
	"updated_by_agent_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"canvas_section_map" jsonb,
	"search_vec" tsvector GENERATED ALWAYS AS (setweight(to_tsvector('english', coalesce(title, '')), 'A')) STORED
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"agent_id" integer,
	"conversation_ref_id" text,
	"event_type" text NOT NULL,
	"source" text NOT NULL,
	"payload" jsonb NOT NULL,
	"dedupe_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "events_task_id_id_uidx" UNIQUE("task_id","id"),
	CONSTRAINT "events_id_ulid_check" CHECK ("id" ~ '^[0-7][0-9A-HJKMNP-TV-Z]{25}$')
);
--> statement-breakpoint
CREATE TABLE "external_identities" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"provider" text NOT NULL,
	"external_workspace_id" text NOT NULL,
	"external_user_id" text NOT NULL,
	"user_id" text NOT NULL,
	"provenance" text NOT NULL,
	"mapped_by_user_id" text,
	"membership_granted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "external_identity_claims" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"integration_id" text NOT NULL,
	"provider" text NOT NULL,
	"external_workspace_id" text NOT NULL,
	"external_user_id" text NOT NULL,
	"admin_issued" boolean DEFAULT false NOT NULL,
	"delivery_pending_at" timestamp with time zone,
	"token_hash" text NOT NULL,
	"email" text,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"consumed_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inbound_provider_files" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"integration_id" text NOT NULL,
	"provider" text NOT NULL,
	"external_workspace_id" text NOT NULL,
	"external_file_id" text NOT NULL,
	"filename" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"upload_id" text,
	"artifact_id" text,
	"failure_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbound_provider_files_provider_check" CHECK ("provider" = 'slack'),
	CONSTRAINT "inbound_provider_files_size_check" CHECK ("size_bytes" >= 0),
	CONSTRAINT "inbound_provider_files_status_check" CHECK ("status" IN ('pending', 'stored', 'attached', 'failed')),
	CONSTRAINT "inbound_provider_files_checkpoint_check" CHECK (("status" = 'pending' AND "upload_id" IS NULL AND "artifact_id" IS NULL)
        OR ("status" = 'stored' AND "upload_id" IS NOT NULL AND "artifact_id" IS NULL)
        OR ("status" = 'attached' AND "upload_id" IS NOT NULL AND "artifact_id" IS NOT NULL)
        OR ("status" = 'failed'))
);
--> statement-breakpoint
CREATE TABLE "inbound_provider_message_revisions" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"integration_id" text NOT NULL,
	"message_id" text NOT NULL,
	"provider_event_id" text NOT NULL,
	"revision_micros" bigint NOT NULL,
	"kind" text NOT NULL,
	"corrected_text" text,
	"text_truncated" boolean DEFAULT false NOT NULL,
	"correction_event_id" text,
	"disposition" text NOT NULL,
	"delivery_state" text DEFAULT 'pending' NOT NULL,
	"target_agent_id" integer,
	"dispatch_attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"enqueued_at" timestamp with time zone,
	"acknowledged_at" timestamp with time zone,
	"undeliverable_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbound_provider_message_revisions_kind_check" CHECK ("kind" IN ('changed', 'deleted')),
	CONSTRAINT "inbound_provider_message_revisions_text_check" CHECK (("kind" = 'changed' AND "corrected_text" IS NOT NULL)
        OR ("kind" = 'deleted' AND "corrected_text" IS NULL)),
	CONSTRAINT "inbound_provider_message_revisions_disposition_check" CHECK ("disposition" IN ('current', 'stale', 'terminal_ignored')),
	CONSTRAINT "inbound_provider_message_revisions_delivery_check" CHECK ("delivery_state" IN ('pending', 'enqueued', 'acknowledged', 'folded', 'suppressed', 'superseded', 'undeliverable')),
	CONSTRAINT "inbound_provider_message_revisions_clock_check" CHECK ("revision_micros" >= 0),
	CONSTRAINT "inbound_provider_message_revisions_attempts_check" CHECK ("dispatch_attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "inbound_provider_messages" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"integration_id" text NOT NULL,
	"source_ref_id" text NOT NULL,
	"source_ref_closed_at_ingest" boolean DEFAULT false NOT NULL,
	"provider" text NOT NULL,
	"external_workspace_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"message_ts" text NOT NULL,
	"thread_ts" text NOT NULL,
	"marker_event_id" text NOT NULL,
	"directed" boolean NOT NULL,
	"addressed" boolean DEFAULT false NOT NULL,
	"sender_trust" text DEFAULT 'third_party' NOT NULL,
	"address_kind" text NOT NULL,
	"address_role_id" text,
	"address_agent_id" integer,
	"current_revision_micros" bigint NOT NULL,
	"current_revision_kind" text DEFAULT 'original' NOT NULL,
	"current_revision_event_id" text NOT NULL,
	"current_revision_id" text,
	"ack_desired_reaction" text,
	"ack_applied_reaction" text,
	"ack_next_attempt_at" timestamp with time zone,
	"ack_attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbound_provider_messages_account_project_task_id_uidx" UNIQUE("account_id","project_id","task_id","id"),
	CONSTRAINT "inbound_provider_messages_provider_check" CHECK ("provider" = 'slack'),
	CONSTRAINT "inbound_provider_messages_sender_trust_check" CHECK ("sender_trust" IN ('principal', 'third_party')),
	CONSTRAINT "inbound_provider_messages_addressed_check" CHECK (NOT "addressed" OR "directed"),
	CONSTRAINT "inbound_provider_messages_route_check" CHECK ("address_kind" IN ('none', 'coordinator', 'role', 'agent')
        AND ("address_kind" <> 'none' OR ("address_role_id" IS NULL AND "address_agent_id" IS NULL))
        AND ("address_kind" <> 'coordinator' OR "address_role_id" IS NULL)
        AND ("address_kind" <> 'agent' OR "address_role_id" IS NULL)),
	CONSTRAINT "inbound_provider_messages_revision_kind_check" CHECK ("current_revision_kind" IN ('original', 'changed', 'deleted')),
	CONSTRAINT "inbound_provider_messages_revision_clock_check" CHECK ("current_revision_micros" >= 0)
);
--> statement-breakpoint
CREATE TABLE "invitations" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"email" text NOT NULL,
	"role" text,
	"status" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"inviter_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "manager_first_start_attempts" (
	"task_id" text PRIMARY KEY,
	"agent_id" integer NOT NULL,
	"runtime_id" text NOT NULL,
	"execution_generation" integer NOT NULL,
	"spawn_incarnation_id" text NOT NULL,
	"request_id" text NOT NULL UNIQUE,
	"witness" jsonb NOT NULL,
	"execution_repo" jsonb NOT NULL,
	"worktree_path" text NOT NULL,
	"acknowledged_by" text,
	"acknowledged_at" timestamp with time zone,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "manager_first_start_attempts_ack_pair_check" CHECK (("acknowledged_by" IS NULL) = ("acknowledged_at" IS NULL)),
	CONSTRAINT "manager_first_start_attempts_verified_ack_check" CHECK ("verified_at" IS NULL OR "acknowledged_at" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "mcp_oauth_pending" (
	"state" text PRIMARY KEY,
	"server_id" text NOT NULL,
	"project_id" text NOT NULL,
	"code_verifier" text NOT NULL,
	"token_endpoint" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "members" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" text NOT NULL,
	"title" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "members_org_user_uidx" UNIQUE("organization_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "memories" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"seq" integer NOT NULL,
	"description" text NOT NULL,
	"kind_id" text NOT NULL,
	"task_id" text,
	"content" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"read_only" boolean DEFAULT false NOT NULL,
	"visibility" integer DEFAULT 15 NOT NULL,
	"terms" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_by_agent_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"migrated_to_rule_at" timestamp with time zone,
	"description_vec" tsvector GENERATED ALWAYS AS (setweight(to_tsvector('english', coalesce(description, '')), 'A') || setweight(to_tsvector('english', coalesce(unc_join_text(terms), '')), 'B')) STORED,
	"description_embedding" vector(384),
	CONSTRAINT "memories_visibility_range" CHECK (("visibility" & 4) = 4 AND "visibility" >= 4 AND "visibility" <= 15)
);
--> statement-breakpoint
CREATE TABLE "memory_changelog" (
	"id" text PRIMARY KEY,
	"memory_id" text,
	"task_id" text,
	"agent_id" integer,
	"action" text NOT NULL,
	"diff" jsonb,
	"rationale" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memory_chunk_neighbors" (
	"chunk_id" text,
	"neighbor_chunk_id" text,
	"sim" real NOT NULL,
	CONSTRAINT "memory_chunk_neighbors_pkey" PRIMARY KEY("chunk_id","neighbor_chunk_id")
);
--> statement-breakpoint
CREATE TABLE "memory_chunks" (
	"id" text PRIMARY KEY,
	"memory_id" text NOT NULL,
	"chunk_index" integer NOT NULL,
	"kind" text NOT NULL,
	"text" text NOT NULL,
	"char_start" integer NOT NULL,
	"char_end" integer NOT NULL,
	"vector" vector(384) NOT NULL,
	"text_vec" tsvector GENERATED ALWAYS AS (to_tsvector('english', coalesce(text, ''))) STORED,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memory_connections" (
	"id" text PRIMARY KEY,
	"from_memory" text NOT NULL,
	"to_memory" text NOT NULL,
	"label" text,
	"position" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_connections_no_self_loop" CHECK ("from_memory" != "to_memory")
);
--> statement-breakpoint
CREATE TABLE "memory_kinds" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outbound_external_file_uploads" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"integration_id" text NOT NULL,
	"provider" text NOT NULL,
	"external_ref_id" text NOT NULL,
	"artifact_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"external_file_id" text,
	"external_message_id" text,
	"bytes_uploaded_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"dispatch_attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbound_external_file_uploads_provider_check" CHECK ("provider" = 'slack'),
	CONSTRAINT "outbound_external_file_uploads_status_check" CHECK ("status" IN ('pending', 'uploading', 'uploaded', 'completing', 'completed', 'failed')),
	CONSTRAINT "outbound_external_file_uploads_attempts_check" CHECK ("dispatch_attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "outbound_external_messages" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"provider" text NOT NULL,
	"external_message_id" text,
	"idempotency_key" text,
	"external_ref_id" text NOT NULL,
	"integration_id" text NOT NULL,
	"agent_id" integer,
	"body_text" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pending_agent_inputs" (
	"id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"target_agent_id" integer NOT NULL,
	"payload" text NOT NULL,
	"kind" text NOT NULL,
	"worker_agent_id" integer,
	"ref_id" text,
	"triggering_event_id" text,
	"notification_id" text,
	"execution_generation" integer,
	"flush_lease_token" text,
	"flush_lease_expires_at" timestamp with time zone,
	"interrupt_first" boolean DEFAULT false NOT NULL,
	"interrupt_dispatched" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pending_agent_inputs_payload_bytes_check" CHECK (octet_length("payload") <= 262144),
	CONSTRAINT "pending_agent_inputs_flush_lease_pair_check" CHECK (("flush_lease_token" IS NULL) = ("flush_lease_expires_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "plans" (
	"id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"content" text NOT NULL,
	"approval_status" text NOT NULL,
	"cycle" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"content_vec" tsvector GENERATED ALWAYS AS (setweight(to_tsvector('english', coalesce(content, '')), 'D')) STORED,
	CONSTRAINT "plans_task_id_uidx" UNIQUE("task_id","id"),
	CONSTRAINT "plans_cycle_check" CHECK ("cycle" IS NULL OR "cycle" >= 1)
);
--> statement-breakpoint
CREATE TABLE "poll_guardrail_episodes" (
	"id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"agent_id" integer NOT NULL,
	"audience" text NOT NULL,
	"waiting_reason" text,
	"session_id" text,
	"turn_incarnation_id" text NOT NULL,
	"turn_epoch" bigint NOT NULL,
	"settings_snapshot" jsonb NOT NULL,
	"first_poll_at" timestamp with time zone NOT NULL,
	"last_poll_at" timestamp with time zone NOT NULL,
	"consecutive_polls" integer NOT NULL,
	"actions" jsonb DEFAULT '{}' NOT NULL,
	"interrupt_due_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"end_reason" text,
	CONSTRAINT "poll_guardrail_episodes_audience_check" CHECK ("audience" IN ('manager','coordinator','worker','validator','goalie','collab')),
	CONSTRAINT "poll_guardrail_episodes_waiting_reason_check" CHECK ("waiting_reason" IS NULL OR "waiting_reason" IN ('question','blocker','plan_approval','validation_gate','pending_input')),
	CONSTRAINT "poll_guardrail_episodes_turn_epoch_check" CHECK ("turn_epoch" >= 0),
	CONSTRAINT "poll_guardrail_episodes_poll_count_check" CHECK ("consecutive_polls" >= 1),
	CONSTRAINT "poll_guardrail_episodes_poll_time_check" CHECK ("last_poll_at" >= "first_poll_at"),
	CONSTRAINT "poll_guardrail_episodes_end_check" CHECK (("ended_at" IS NULL AND "end_reason" IS NULL)
        OR ("ended_at" IS NOT NULL AND "end_reason" IN ('productive_call','window_expired','identity_changed','turn_changed','gate_resolved','pending_input','agent_stopped','settings_changed','nudge_only','interrupt_terminal','task_ended','reset'))),
	CONSTRAINT "poll_guardrail_episodes_settings_check" CHECK (jsonb_typeof("settings_snapshot") = 'object'
        AND "settings_snapshot" ?& ARRAY['version','revision','mode','audienceMask','windowMs','nudgeThreshold','interruptThreshold','interruptDelayMs']
        AND ("settings_snapshot" - 'version' - 'revision' - 'mode' - 'audienceMask' - 'windowMs' - 'nudgeThreshold' - 'interruptThreshold' - 'interruptDelayMs') = '{}'::jsonb
        AND jsonb_typeof("settings_snapshot" -> 'version') = 'number'
        AND jsonb_typeof("settings_snapshot" -> 'revision') = 'number'
        AND jsonb_typeof("settings_snapshot" -> 'mode') = 'string'
        AND jsonb_typeof("settings_snapshot" -> 'audienceMask') = 'number'
        AND jsonb_typeof("settings_snapshot" -> 'windowMs') = 'number'
        AND jsonb_typeof("settings_snapshot" -> 'nudgeThreshold') = 'number'
        AND jsonb_typeof("settings_snapshot" -> 'interruptThreshold') = 'number'
        AND jsonb_typeof("settings_snapshot" -> 'interruptDelayMs') = 'number'
        AND ("settings_snapshot" ->> 'version') ~ '^[0-9]+$'
        AND ("settings_snapshot" ->> 'revision') ~ '^[0-9]+$'
        AND ("settings_snapshot" ->> 'audienceMask') ~ '^[0-9]+$'
        AND ("settings_snapshot" ->> 'windowMs') ~ '^[0-9]+$'
        AND ("settings_snapshot" ->> 'nudgeThreshold') ~ '^[0-9]+$'
        AND ("settings_snapshot" ->> 'interruptThreshold') ~ '^[0-9]+$'
        AND ("settings_snapshot" ->> 'interruptDelayMs') ~ '^[0-9]+$'
        AND ("settings_snapshot" ->> 'version')::integer = 1
        AND ("settings_snapshot" ->> 'revision')::bigint BETWEEN 0 AND 2147483647
        AND "settings_snapshot" ->> 'mode' IN ('off','nudge','nudge_then_interrupt')
        AND ("settings_snapshot" ->> 'audienceMask')::integer BETWEEN 0 AND 63
        AND ("settings_snapshot" ->> 'mode' = 'off' OR ("settings_snapshot" ->> 'audienceMask')::integer <> 0)
        AND ("settings_snapshot" ->> 'windowMs')::integer BETWEEN 10000 AND 300000
        AND ("settings_snapshot" ->> 'nudgeThreshold')::integer BETWEEN 3 AND 20
        AND ("settings_snapshot" ->> 'interruptThreshold')::integer BETWEEN 4 AND 30
        AND ("settings_snapshot" ->> 'interruptThreshold')::integer >= ("settings_snapshot" ->> 'nudgeThreshold')::integer + 1
        AND ("settings_snapshot" ->> 'interruptDelayMs')::integer BETWEEN 100 AND 5000
        AND ("settings_snapshot" ->> 'interruptDelayMs')::integer < ("settings_snapshot" ->> 'windowMs')::integer),
	CONSTRAINT "poll_guardrail_episodes_actions_check" CHECK (jsonb_typeof("actions") = 'object'
        AND ("actions" - 'nudge' - 'interrupt') = '{}'::jsonb
        AND octet_length("actions"::text) <= 16384
        AND ("actions" -> 'nudge' IS NULL OR (
          jsonb_typeof("actions" -> 'nudge') = 'object'
          AND "actions" #>> '{nudge,version}' = '1'
          AND "actions" #>> '{nudge,status}' = 'returned'
          AND "actions" #>> '{nudge,outcome}' = 'mcp_error_returned'
        ))
        AND ("actions" -> 'interrupt' IS NULL OR (
          jsonb_typeof("actions" -> 'interrupt') = 'object'
          AND "actions" #>> '{interrupt,version}' = '1'
          AND "actions" #>> '{interrupt,status}' IN ('pending','claimed','dispatching','applied','skipped','failed','unconfirmed')
        ))
        AND (
          ("actions" -> 'interrupt' IS NULL AND "interrupt_due_at" IS NULL)
          OR ("actions" #>> '{interrupt,status}' IN ('pending','claimed','dispatching') AND "interrupt_due_at" IS NOT NULL)
          OR ("actions" #>> '{interrupt,status}' IN ('applied','skipped','failed','unconfirmed') AND "interrupt_due_at" IS NULL)
        ))
);
--> statement-breakpoint
CREATE TABLE "project_api_keys" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"queue_id" text NOT NULL,
	"workflow_id" text NOT NULL,
	"label" text NOT NULL,
	"token_prefix" text NOT NULL,
	"token_last_four" varchar(4) NOT NULL,
	"token_hash" text NOT NULL UNIQUE,
	"webhook_url" text,
	"webhook_auth_header" text,
	"webhook_auth_value" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "project_command_guardrails" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"reason" text NOT NULL,
	"command_prefix" text[] NOT NULL,
	"model_match" text DEFAULT '' NOT NULL,
	"audience_mask" integer NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_command_guardrails_name_check" CHECK (char_length("name") BETWEEN 1 AND 200),
	CONSTRAINT "project_command_guardrails_reason_check" CHECK (char_length("reason") BETWEEN 1 AND 2048),
	CONSTRAINT "project_command_guardrails_prefix_check" CHECK (array_ndims("command_prefix") = 1
        AND cardinality("command_prefix") BETWEEN 1 AND 16
        AND array_position("command_prefix", NULL) IS NULL
        AND array_to_string("command_prefix", ' ') ~ '^[A-Za-z0-9_./:@%+=,-]{1,64}( [A-Za-z0-9_./:@%+=,-]{1,64}){0,15}$'),
	CONSTRAINT "project_command_guardrails_model_match_check" CHECK (char_length("model_match") <= 255 AND "model_match" = btrim("model_match")),
	CONSTRAINT "project_command_guardrails_audience_check" CHECK ("audience_mask" BETWEEN 1 AND 63),
	CONSTRAINT "project_command_guardrails_position_check" CHECK ("position" BETWEEN 0 AND 2147483647)
);
--> statement-breakpoint
CREATE TABLE "project_integrations" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"provider" text NOT NULL,
	"external_workspace_id" text NOT NULL,
	"external_workspace_name" text,
	"queue_id" text NOT NULL,
	"workflow_id" text NOT NULL,
	"bot_token" text NOT NULL,
	"signing_secret" text NOT NULL,
	"bot_user_id" text NOT NULL,
	"app_id" text,
	"disabled_at" timestamp with time zone,
	"disabled_reason" text,
	"lifecycle_revision" integer DEFAULT 0 NOT NULL,
	"teardown_pending_at" timestamp with time zone,
	"teardown_next_attempt_at" timestamp with time zone,
	"teardown_last_attempt_at" timestamp with time zone,
	"health_checked_at" timestamp with time zone,
	"health_error" text,
	"rate_limited_at" timestamp with time zone,
	"rate_limited_minute" integer,
	"last_inbound_event_at" timestamp with time zone,
	"last_inbound_event_type" text,
	"last_inbound_event_channel_id" text,
	"task_notifications_enabled" boolean DEFAULT true NOT NULL,
	"self_serve_claim_enabled" boolean DEFAULT true NOT NULL,
	"dm_personal_runtime" boolean DEFAULT false NOT NULL,
	"roster_scan_state" text DEFAULT 'pending' NOT NULL,
	"roster_scan_started_at" timestamp with time zone,
	"roster_scan_completed_at" timestamp with time zone,
	"roster_scan_error" text,
	"roster_scan_truncated" boolean DEFAULT false NOT NULL,
	"roster_warnings_overflow" integer DEFAULT 0 NOT NULL,
	"roster_warnings" jsonb DEFAULT '[]' NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_integrations_account_project_id_uidx" UNIQUE("account_id","project_id","id"),
	CONSTRAINT "project_integrations_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "project_integrations_disabled_shape_check" CHECK ((disabled_at IS NULL) = (disabled_reason IS NULL)),
	CONSTRAINT "project_integrations_lifecycle_revision_check" CHECK ("lifecycle_revision" >= 0)
);
--> statement-breakpoint
CREATE TABLE "project_links" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"source_project_id" text NOT NULL,
	"target_project_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_mcp_oauth_tokens" (
	"id" text PRIMARY KEY,
	"server_id" text NOT NULL UNIQUE,
	"access_token" text NOT NULL,
	"refresh_token" text,
	"expires_at" timestamp with time zone,
	"token_endpoint" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_mcp_servers" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"alias" text NOT NULL,
	"url" text NOT NULL,
	"auth_type" text DEFAULT 'none' NOT NULL,
	"bearer_token" text,
	"oauth_client_id" text,
	"oauth_scopes" text,
	"oauth_client_source" text,
	"oauth_client_redirect_uri" text,
	"oauth_client_scope" text,
	"static_headers" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_members" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"user_id" text NOT NULL,
	"responsibility" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_task_card_counters" (
	"project_id" text PRIMARY KEY,
	"seq" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" text PRIMARY KEY,
	"slug" text NOT NULL,
	"account_id" text NOT NULL,
	"repo_url" text,
	"default_branch" text,
	"git_provider" text,
	"git_token" text,
	"description" text,
	"manager_role_id" text,
	"webhook_secret" text,
	"webhook_id" text,
	"nudge_on_ci_failure" boolean DEFAULT true NOT NULL,
	"nudge_on_merge_conflict" boolean DEFAULT true NOT NULL,
	"auto_resume_on_quota" boolean DEFAULT true NOT NULL,
	"memory_enabled" boolean DEFAULT true NOT NULL,
	"is_hub" boolean DEFAULT false NOT NULL,
	"memory_embedding_search" boolean DEFAULT false NOT NULL,
	"task_data_retention_days" integer DEFAULT 30,
	"conversation_retention_override_days" integer,
	"memory_settings" jsonb,
	"flags" jsonb,
	"poll_guardrail_settings" jsonb DEFAULT '{"version":1,"revision":0,"mode":"nudge_then_interrupt","audienceMask":63,"windowMs":60000,"nudgeThreshold":6,"interruptThreshold":8,"interruptDelayMs":500}' NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"validator_max_todos" integer DEFAULT 2 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "projects_account_id_uidx" UNIQUE("account_id","id"),
	CONSTRAINT "projects_hub_check" CHECK (NOT "is_hub" OR (
        "memory_enabled" = false
        AND "repo_url" IS NULL AND "default_branch" IS NULL
        AND "git_provider" IS NULL AND "git_token" IS NULL)),
	CONSTRAINT "projects_poll_guardrail_settings_check" CHECK (jsonb_typeof("poll_guardrail_settings") = 'object'
        AND "poll_guardrail_settings" ?& ARRAY['version','revision','mode','audienceMask','windowMs','nudgeThreshold','interruptThreshold','interruptDelayMs']
        AND ("poll_guardrail_settings" - 'version' - 'revision' - 'mode' - 'audienceMask' - 'windowMs' - 'nudgeThreshold' - 'interruptThreshold' - 'interruptDelayMs') = '{}'::jsonb
        AND jsonb_typeof("poll_guardrail_settings" -> 'version') = 'number'
        AND jsonb_typeof("poll_guardrail_settings" -> 'revision') = 'number'
        AND jsonb_typeof("poll_guardrail_settings" -> 'mode') = 'string'
        AND jsonb_typeof("poll_guardrail_settings" -> 'audienceMask') = 'number'
        AND jsonb_typeof("poll_guardrail_settings" -> 'windowMs') = 'number'
        AND jsonb_typeof("poll_guardrail_settings" -> 'nudgeThreshold') = 'number'
        AND jsonb_typeof("poll_guardrail_settings" -> 'interruptThreshold') = 'number'
        AND jsonb_typeof("poll_guardrail_settings" -> 'interruptDelayMs') = 'number'
        AND ("poll_guardrail_settings" ->> 'version') ~ '^[0-9]+$'
        AND ("poll_guardrail_settings" ->> 'revision') ~ '^[0-9]+$'
        AND ("poll_guardrail_settings" ->> 'audienceMask') ~ '^[0-9]+$'
        AND ("poll_guardrail_settings" ->> 'windowMs') ~ '^[0-9]+$'
        AND ("poll_guardrail_settings" ->> 'nudgeThreshold') ~ '^[0-9]+$'
        AND ("poll_guardrail_settings" ->> 'interruptThreshold') ~ '^[0-9]+$'
        AND ("poll_guardrail_settings" ->> 'interruptDelayMs') ~ '^[0-9]+$'
        AND ("poll_guardrail_settings" ->> 'version')::integer = 1
        AND ("poll_guardrail_settings" ->> 'revision')::bigint BETWEEN 0 AND 2147483647
        AND "poll_guardrail_settings" ->> 'mode' IN ('off','nudge','nudge_then_interrupt')
        AND ("poll_guardrail_settings" ->> 'audienceMask')::integer BETWEEN 0 AND 63
        AND ("poll_guardrail_settings" ->> 'mode' = 'off' OR ("poll_guardrail_settings" ->> 'audienceMask')::integer <> 0)
        AND ("poll_guardrail_settings" ->> 'windowMs')::integer BETWEEN 10000 AND 300000
        AND ("poll_guardrail_settings" ->> 'nudgeThreshold')::integer BETWEEN 3 AND 20
        AND ("poll_guardrail_settings" ->> 'interruptThreshold')::integer BETWEEN 4 AND 30
        AND ("poll_guardrail_settings" ->> 'interruptThreshold')::integer >= ("poll_guardrail_settings" ->> 'nudgeThreshold')::integer + 1
        AND ("poll_guardrail_settings" ->> 'interruptDelayMs')::integer BETWEEN 100 AND 5000
        AND ("poll_guardrail_settings" ->> 'interruptDelayMs')::integer < ("poll_guardrail_settings" ->> 'windowMs')::integer)
);
--> statement-breakpoint
CREATE TABLE "queues" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"runtime_id" text,
	"name" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"kind" text DEFAULT 'general' NOT NULL,
	"goal_task_id" text,
	"concurrency" integer,
	"window_start_minute" integer,
	"window_end_minute" integer,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"next_run_active_from" timestamp with time zone,
	"halted_at" timestamp with time zone,
	"halt_reason" text,
	"paused_at" timestamp with time zone,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "queues_project_id_uidx" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "roles" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"system_prompt" text NOT NULL,
	"agent" jsonb NOT NULL,
	"is_validator" boolean DEFAULT false NOT NULL,
	"avatar_variant" integer DEFAULT 0 NOT NULL,
	"scope_project_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"search_vec" tsvector GENERATED ALWAYS AS (setweight(to_tsvector('english', coalesce(name, '')), 'A') || setweight(to_tsvector('english', coalesce(description, '')), 'B') || setweight(to_tsvector('english', coalesce(system_prompt, '')), 'C')) STORED
);
--> statement-breakpoint
CREATE TABLE "runtime_signal_receipt_retention" (
	"runtime_id" text PRIMARY KEY,
	"completed_count" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runtime_signal_receipts" (
	"runtime_id" text,
	"signal_id" text,
	"signal_type" text NOT NULL,
	"payload_hash" text,
	"stream_epoch" text,
	"state_sequence" bigint,
	"execution_generation" bigint,
	"spawn_incarnation_id" text,
	"turn_epoch" bigint,
	"result" text DEFAULT 'pending' NOT NULL,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runtime_signal_receipts_pkey" PRIMARY KEY("runtime_id","signal_id"),
	CONSTRAINT "runtime_signal_receipts_lease_shape_check" CHECK (("result" = 'leased' AND "lease_token" IS NOT NULL AND "lease_expires_at" IS NOT NULL AND "completed_at" IS NULL) OR ("result" = 'pending' AND "lease_token" IS NULL AND "lease_expires_at" IS NULL AND "completed_at" IS NULL) OR ("result" = 'completed' AND "lease_token" IS NULL AND "lease_expires_at" IS NULL AND "completed_at" IS NOT NULL) OR ("result" = 'processed' AND "lease_token" IS NULL AND "lease_expires_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "runtimes" (
	"id" text PRIMARY KEY,
	"owner_type" text NOT NULL,
	"owner_id" text NOT NULL,
	"name" text NOT NULL,
	"api_key_hash" text NOT NULL,
	"status" text NOT NULL,
	"available_adapters" jsonb DEFAULT '[]' NOT NULL,
	"env" jsonb DEFAULT '{}' NOT NULL,
	"connected_at" timestamp with time zone,
	"active_connection_id" text,
	"active_connection_seq" bigint,
	"state_stream_epoch" text,
	"state_stream_sequence" bigint DEFAULT 0 NOT NULL,
	"last_usage" jsonb,
	"last_usage_probe_at" timestamp with time zone,
	"events_since_last_usage_probe" integer DEFAULT 0 NOT NULL,
	"cpu_cores" integer,
	"total_ram_bytes" bigint
);
--> statement-breakpoint
CREATE TABLE "scheduler_pass_cursors" (
	"pass" text PRIMARY KEY,
	"cursor" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" text PRIMARY KEY,
	"expires_at" timestamp with time zone NOT NULL,
	"token" text NOT NULL UNIQUE,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL,
	"active_organization_id" text
);
--> statement-breakpoint
CREATE TABLE "slack_event_notices" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"integration_id" text NOT NULL,
	"provider" text NOT NULL,
	"external_workspace_id" text NOT NULL,
	"task_id" text,
	"source_ref_id" text,
	"channel_id" text NOT NULL,
	"message_ts" text NOT NULL,
	"thread_ts" text NOT NULL,
	"purpose" text NOT NULL,
	"body" text NOT NULL,
	"operation" text DEFAULT 'post' NOT NULL,
	"target_external_user_id" text,
	"target_external_message_id" text,
	"external_message_id" text,
	"desired_generation" integer DEFAULT 1 NOT NULL,
	"delivered_generation" integer DEFAULT 0 NOT NULL,
	"delivered_at" timestamp with time zone,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"dispatch_attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"undeliverable_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_event_notices_provider_check" CHECK ("provider" = 'slack'),
	CONSTRAINT "slack_event_notices_body_check" CHECK (length("body") BETWEEN 1 AND 2000),
	CONSTRAINT "slack_event_notices_operation_check" CHECK ("operation" IN ('post', 'update', 'ephemeral')
        AND ("operation" = 'ephemeral') = ("target_external_user_id" IS NOT NULL)
        AND ("operation" <> 'ephemeral' OR ("target_external_message_id" IS NULL AND "external_message_id" IS NULL))),
	CONSTRAINT "slack_event_notices_generation_check" CHECK ("desired_generation" >= 1 AND "delivered_generation" >= 0 AND "delivered_generation" <= "desired_generation")
);
--> statement-breakpoint
CREATE TABLE "slack_pending_dm_decisions" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"integration_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"external_user_id" text,
	"user_id" text NOT NULL,
	"integration_lifecycle_revision" integer NOT NULL,
	"resolution" text DEFAULT 'pending' NOT NULL,
	"resolved_ref_id" text,
	"resolved_task_id" text,
	"expires_at" timestamp with time zone NOT NULL,
	"picker_posted_at" timestamp with time zone,
	"picker_attempts" integer DEFAULT 0 NOT NULL,
	"picker_next_attempt_at" timestamp with time zone,
	"picker_abandoned_reason" text,
	"quote_notice_id" text,
	"quote_from" integer DEFAULT 0 NOT NULL,
	"input_activated_at" timestamp with time zone,
	"activation_attempts" integer DEFAULT 0 NOT NULL,
	"activation_next_attempt_at" timestamp with time zone,
	"activation_abandoned_reason" text,
	"scrubbed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_pending_dm_decisions_account_project_id_uidx" UNIQUE("account_id","project_id","id"),
	CONSTRAINT "slack_pending_dm_decisions_resolution_check" CHECK ("resolution" IN ('pending', 'resolved', 'expired', 'abandoned')),
	CONSTRAINT "slack_pending_dm_decisions_channel_check" CHECK (length("channel_id") > 0),
	CONSTRAINT "slack_pending_dm_decisions_attempts_check" CHECK ("picker_attempts" >= 0 AND "activation_attempts" >= 0),
	CONSTRAINT "slack_pending_dm_decisions_quote_from_check" CHECK ("quote_from" >= 0),
	CONSTRAINT "slack_pending_dm_decisions_identity_check" CHECK (("external_user_id" IS NOT NULL) = ("scrubbed_at" IS NULL)),
	CONSTRAINT "slack_pending_dm_decisions_scrub_check" CHECK ("scrubbed_at" IS NULL
        OR ("resolution" <> 'pending'
          AND ("resolution" <> 'resolved'
            OR "input_activated_at" IS NOT NULL
            OR "activation_abandoned_reason" IS NOT NULL))),
	CONSTRAINT "slack_pending_dm_decisions_state_check" CHECK (("resolution" = 'resolved'
          OR ("resolved_ref_id" IS NULL AND "resolved_task_id" IS NULL))
        AND ("picker_next_attempt_at" IS NULL OR "resolution" = 'pending')
        AND ("picker_abandoned_reason" IS NULL OR "resolution" = 'abandoned')
        AND ("resolution" <> 'abandoned' OR "picker_abandoned_reason" IS NOT NULL)
        AND ("quote_notice_id" IS NULL OR "resolution" = 'resolved')
        AND ("input_activated_at" IS NULL OR "resolution" = 'resolved')
        AND ("activation_next_attempt_at" IS NULL OR "resolution" = 'resolved')
        AND ("activation_abandoned_reason" IS NULL OR "resolution" = 'resolved'))
);
--> statement-breakpoint
CREATE TABLE "slack_pending_dm_messages" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"integration_id" text NOT NULL,
	"decision_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"message_ts" text NOT NULL,
	"text" text NOT NULL,
	"text_truncated" boolean DEFAULT false NOT NULL,
	"subtype" text,
	"revision_micros" bigint NOT NULL,
	"revision_event_id" text NOT NULL,
	"sequence" integer NOT NULL,
	"staged_files" jsonb DEFAULT '[]' NOT NULL,
	"attachment_issues" jsonb,
	"activated_provider_message_id" text,
	"scrubbed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_pending_dm_messages_text_check" CHECK (length("text") <= 40000),
	CONSTRAINT "slack_pending_dm_messages_sequence_check" CHECK ("sequence" >= 0),
	CONSTRAINT "slack_pending_dm_messages_staged_files_check" CHECK (jsonb_typeof("staged_files") = 'array' AND jsonb_array_length("staged_files") <= 10),
	CONSTRAINT "slack_pending_dm_messages_revision_clock_check" CHECK ("revision_micros" >= 0)
);
--> statement-breakpoint
CREATE TABLE "slack_task_notifications" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"integration_id" text NOT NULL,
	"source_ref_id" text,
	"channel_id" text NOT NULL,
	"message_ts" text NOT NULL,
	"thread_ts" text NOT NULL,
	"desired_state" text NOT NULL,
	"desired_cause" text NOT NULL,
	"desired_generation" integer DEFAULT 1 NOT NULL,
	"source_task_cycle" integer,
	"source_task_revision" integer,
	"delivered_generation" integer DEFAULT 0 NOT NULL,
	"desired_suppressed" boolean DEFAULT false NOT NULL,
	"terminal_snapshot" text,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"dispatch_attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"undeliverable_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_task_notifications_generation_check" CHECK ("desired_generation" > 0 AND "delivered_generation" >= 0 AND "delivered_generation" <= "desired_generation"),
	CONSTRAINT "slack_task_notifications_source_fence_check" CHECK (("source_task_cycle" IS NULL AND "source_task_revision" IS NULL) OR ("source_task_cycle" > 0 AND "source_task_revision" > 0)),
	CONSTRAINT "slack_task_notifications_terminal_snapshot_check" CHECK ("terminal_snapshot" IS NULL OR length("terminal_snapshot") <= 2000)
);
--> statement-breakpoint
CREATE TABLE "task_card_changes" (
	"project_id" text,
	"card_change_seq" bigint,
	"task_id" text NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_card_changes_pkey" PRIMARY KEY("project_id","card_change_seq"),
	CONSTRAINT "task_card_changes_kind_check" CHECK ("kind" IN ('upsert', 'delete'))
);
--> statement-breakpoint
CREATE TABLE "task_command_receipts" (
	"scope" text NOT NULL,
	"scope_id" text NOT NULL,
	"command_id" text NOT NULL,
	"payload_hash" char(64) NOT NULL,
	"task_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_command_receipts_scope_command_uidx" UNIQUE("scope","scope_id","command_id")
);
--> statement-breakpoint
CREATE TABLE "task_effects" (
	"id" text PRIMARY KEY,
	"transition_id" text NOT NULL,
	"task_id" text NOT NULL,
	"effect_kind" text NOT NULL,
	"target" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"ambiguous_at" timestamp with time zone,
	"ambiguity_detail" jsonb,
	"attempt_state" text,
	"dispatched_at" timestamp with time zone,
	"runtime_id" text,
	"agent_id" text,
	"execution_generation" integer,
	"spawn_incarnation_id" text,
	"turn_epoch" integer,
	"origin_revision" integer NOT NULL,
	"origin_cycle" integer NOT NULL,
	"payload" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_effects_transition_kind_target_uidx" UNIQUE("transition_id","effect_kind","target"),
	CONSTRAINT "task_effects_lease_pair_check" CHECK (("lease_token" IS NULL) = ("lease_expires_at" IS NULL)),
	CONSTRAINT "task_effects_leased_token_check" CHECK ("state" <> 'leased' OR "lease_token" IS NOT NULL),
	CONSTRAINT "task_effects_runtime_owner_fences_check" CHECK ("effect_kind" NOT IN ('runtime_spawn', 'runtime_stop', 'runtime_wake', 'runtime_input') OR ("runtime_id" IS NOT NULL AND "agent_id" IS NOT NULL AND "execution_generation" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "task_external_ref_audit_facts" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"provider" text NOT NULL,
	"kind" text NOT NULL,
	"external_id" text,
	"ref_created_at" timestamp with time zone NOT NULL,
	"ref_closed_at" timestamp with time zone NOT NULL,
	"identity_retain_until" timestamp with time zone,
	"identity_pruned_at" timestamp with time zone,
	"archived_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_external_ref_audit_facts_identity_check" CHECK ((provider = 'slack' AND identity_retain_until IS NOT NULL AND ((external_id IS NOT NULL AND identity_pruned_at IS NULL) OR (external_id IS NULL AND identity_pruned_at IS NOT NULL)))
        OR (provider = 'unc' AND kind = 'unc_breakout' AND external_id IS NULL AND identity_retain_until IS NULL AND identity_pruned_at IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "task_external_refs" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"provider" text NOT NULL,
	"external_id" text NOT NULL,
	"kind" text NOT NULL,
	"owner_user_id" text,
	"closed_at" timestamp with time zone,
	"status_text" text,
	"status_set_at" timestamp with time zone,
	"origin_message_id" text,
	"picker_ack_response_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_external_refs_account_project_task_id_uidx" UNIQUE("account_id","project_id","task_id","id"),
	CONSTRAINT "task_external_refs_kind_owner_check" CHECK ((provider = 'slack' AND kind = 'main' AND owner_user_id IS NULL)
        OR (provider = 'slack' AND kind = 'breakout' AND (owner_user_id IS NOT NULL OR closed_at IS NOT NULL))
        OR (provider = 'slack' AND kind = 'dm' AND (owner_user_id IS NOT NULL OR closed_at IS NOT NULL))
        OR (provider = 'unc' AND kind = 'unc_breakout' AND owner_user_id IS NULL))
);
--> statement-breakpoint
CREATE TABLE "task_initial_assignment_intents" (
	"transition_id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"agent_id" integer NOT NULL,
	"execution_generation" integer NOT NULL,
	"notification_id" text NOT NULL UNIQUE,
	"payload" text NOT NULL,
	"delivered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "task_plan_cycle_claims" (
	"task_id" text,
	"cycle" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_plan_cycle_claims_pkey" PRIMARY KEY("task_id","cycle"),
	CONSTRAINT "task_plan_cycle_claims_cycle_check" CHECK ("cycle" >= 1)
);
--> statement-breakpoint
CREATE TABLE "task_scheduler_claims" (
	"id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"project_id" text NOT NULL,
	"queue_id" text NOT NULL,
	"runtime_id" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'claimed' NOT NULL,
	"expected_revision" integer NOT NULL,
	"cycle" integer NOT NULL,
	"plan_id" text,
	"slot_key" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_scheduler_claims_revision_check" CHECK ("expected_revision" >= 1),
	CONSTRAINT "task_scheduler_claims_cycle_check" CHECK ("cycle" >= 1),
	CONSTRAINT "task_scheduler_claims_plan_shape_check" CHECK (("kind" = 'approved_release') = ("plan_id" IS NOT NULL)),
	CONSTRAINT "task_scheduler_claims_consumed_shape_check" CHECK (("status" = 'claimed' AND "consumed_at" IS NULL) OR ("status" IN ('handoff', 'consumed') AND "consumed_at" IS NOT NULL) OR "status" = 'expired')
);
--> statement-breakpoint
CREATE TABLE "task_states" (
	"task_id" text PRIMARY KEY,
	"revision" integer NOT NULL,
	"cycle" integer NOT NULL,
	"phase" text NOT NULL,
	"outcome" text,
	"closure_cause" text,
	"closed_from_phase" text,
	"plan_gate" text NOT NULL,
	"assess_mode" text NOT NULL,
	"attention" jsonb NOT NULL,
	"activity" jsonb NOT NULL,
	"mode" jsonb NOT NULL,
	"transition_id" text NOT NULL,
	"command_id" text,
	"initialized_by" text NOT NULL,
	"initialization_version" integer NOT NULL,
	"current_plan_id" text,
	"active_plan_validation_id" text,
	"active_code_validation_id" text,
	"deliverable_review_owner_kind" text,
	"deliverable_review_owner_id" text,
	"pending_user_question_ids" jsonb NOT NULL,
	"pending_runtime_input_effect_ids" jsonb NOT NULL,
	"phase_changed_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"health" text NOT NULL,
	"health_diagnostics" jsonb,
	CONSTRAINT "task_states_revision_check" CHECK ("revision" >= 1),
	CONSTRAINT "task_states_cycle_check" CHECK ("cycle" >= 1),
	CONSTRAINT "task_states_initialization_version_check" CHECK ("initialization_version" >= 1),
	CONSTRAINT "task_states_phase_outcome_check" CHECK (("phase" = 'closed') = ("outcome" IS NOT NULL)),
	CONSTRAINT "task_states_outcome_closure_cause_check" CHECK (("outcome" IS NOT NULL) = ("closure_cause" IS NOT NULL)),
	CONSTRAINT "task_states_outcome_closed_from_phase_check" CHECK (("outcome" IS NOT NULL) = ("closed_from_phase" IS NOT NULL)),
	CONSTRAINT "task_states_outcome_finished_at_check" CHECK (("outcome" IS NOT NULL) = ("finished_at" IS NOT NULL)),
	CONSTRAINT "task_states_deliverable_review_owner_check" CHECK (("deliverable_review_owner_kind" IS NULL) = ("deliverable_review_owner_id" IS NULL)),
	CONSTRAINT "task_states_live_transition_command_check" CHECK (("initialized_by" = 'live_transition') = ("command_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "task_transitions" (
	"id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"command_id" text NOT NULL,
	"command_kind" text,
	"guard_id" text,
	"ingress" text NOT NULL,
	"payload_hash" char(64) NOT NULL,
	"previous_revision" integer,
	"revision" integer NOT NULL,
	"event_id" text,
	"changed_axes" jsonb NOT NULL,
	"state" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_transitions_previous_revision_check" CHECK (("previous_revision" IS NULL) = ("revision" = 1)),
	CONSTRAINT "task_transitions_baseline_command_kind_check" CHECK (("previous_revision" IS NULL) = ("command_kind" IS NULL)),
	CONSTRAINT "task_transitions_fixture_identity_check" CHECK (COALESCE("command_kind" = 'install_fixture_preset', false) = COALESCE("guard_id" = 'fixture_setup_to_preset', false)),
	CONSTRAINT "task_transitions_fixture_predecessor_check" CHECK ("command_kind" <> 'install_fixture_preset' OR "previous_revision" = 1)
);
--> statement-breakpoint
CREATE TABLE "tasks" (
	"id" text PRIMARY KEY,
	"slug" varchar(31) NOT NULL,
	"project_id" text NOT NULL,
	"number" integer NOT NULL,
	"kind" text DEFAULT 'regular' NOT NULL,
	"deliverable" text DEFAULT 'code' NOT NULL,
	"lifecycle" text DEFAULT 'finite' NOT NULL,
	"origin" text DEFAULT 'ui' NOT NULL,
	"workflow_id" text,
	"runtime_id" text,
	"related_task_id" text,
	"queue_id" text,
	"goal_task_id" text,
	"progress_pct" integer,
	"progress_note" text,
	"merge_commit_sha" text,
	"promoted_to_backlog_at" timestamp with time zone,
	"goal_drop_pending_at" timestamp with time zone,
	"queued_at" timestamp with time zone,
	"queue_position" integer,
	"queue_released_at" timestamp with time zone,
	"dormancy_started_at" timestamp with time zone,
	"dormancy_blocked_reason" text,
	"ci_green_notified_at" timestamp with time zone,
	"goal_milestone_notified_at" timestamp with time zone,
	"title" text NOT NULL,
	"content" text NOT NULL,
	"brief" text DEFAULT '' NOT NULL,
	"require_plan_approval" boolean DEFAULT true NOT NULL,
	"run_dev_server" boolean DEFAULT false NOT NULL,
	"validation_effort" "validation_effort" DEFAULT 'off'::"validation_effort" NOT NULL,
	"goal_child_validation_effort" jsonb,
	"base_branch" text,
	"worker_agent_overrides" jsonb,
	"dirty" boolean DEFAULT false NOT NULL,
	"schema" text,
	"summary" text,
	"api_key_id" text,
	"integration_id" text,
	"external_id" text,
	"metadata" jsonb,
	"inputs" jsonb,
	"created_by" text NOT NULL,
	"events_visible_after_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"card_change_seq" bigint,
	"next_run_at" timestamp with time zone,
	"repeat_count" integer,
	"repeat_unit" "task_repeat_unit",
	"search_vec" tsvector GENERATED ALWAYS AS (setweight(to_tsvector('english', coalesce(title, '')), 'A') || setweight(to_tsvector('english', coalesce(brief, '')), 'B') || setweight(to_tsvector('english', coalesce(content, '')), 'C')) STORED,
	CONSTRAINT "tasks_project_id_uidx" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "todos" (
	"id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"seq" integer NOT NULL,
	"content" text NOT NULL,
	"completed" boolean DEFAULT false NOT NULL,
	"resolution" text,
	"answered_by_user_id" text,
	"pending_answer" jsonb,
	"commit_sha" text,
	"webhook_comment_ref" jsonb,
	"created_by_agent_id" integer,
	"kind" text NOT NULL,
	"parent_todo_id" text,
	"linked_todo_id" text,
	"target_type" text NOT NULL,
	"target_agent_id" integer,
	"target_user" text,
	"target_user_id" text,
	"choices" jsonb,
	"questions" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "todos_target_shape_chk" CHECK (("target_type" = 'agent' AND "target_agent_id" IS NOT NULL AND "target_user" IS NULL)
          OR ("target_type" = 'user' AND "target_user" IS NOT NULL AND "target_agent_id" IS NULL AND "kind" = 'question')),
	CONSTRAINT "todos_todo_kind_no_parent_chk" CHECK ("kind" <> 'todo' OR "parent_todo_id" IS NULL),
	CONSTRAINT "todos_choices_scope_chk" CHECK ("choices" IS NULL OR ("kind" = 'question' AND "target_type" = 'user')),
	CONSTRAINT "todos_questions_scope_chk" CHECK ("questions" IS NULL OR ("kind" = 'question' AND "target_type" = 'user'))
);
--> statement-breakpoint
CREATE TABLE "ui_membership_invalidations" (
	"membership_id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "uploads" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text,
	"draft_id" text,
	"uploaded_by" text,
	"filename" text NOT NULL,
	"stored_path" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"mime_type" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uploads_project_task_id_uidx" UNIQUE("project_id","task_id","id"),
	CONSTRAINT "uploads_scope_chk" CHECK (("task_id" IS NOT NULL) <> ("draft_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "user_api_tokens" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"agent_id" integer NOT NULL,
	"label" text NOT NULL,
	"token_prefix" text NOT NULL,
	"token_last_four" varchar(4) NOT NULL,
	"token_hash" text NOT NULL UNIQUE,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "user_project_runtime_prefs" (
	"user_id" text,
	"project_id" text,
	"runtime_id" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_project_runtime_prefs_pkey" PRIMARY KEY("user_id","project_id")
);
--> statement-breakpoint
CREATE TABLE "user_push_subscriptions" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"endpoint" text NOT NULL UNIQUE,
	"p256dh" text NOT NULL,
	"auth" text NOT NULL,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" text PRIMARY KEY,
	"name" text NOT NULL,
	"email" text NOT NULL UNIQUE,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"git_email" text,
	"include_co_authored_by" boolean DEFAULT true NOT NULL,
	"notification_prefs" jsonb DEFAULT '{"question":true,"planApproval":true,"taskReview":true,"goalReached":true,"goalInput":true,"goalMilestone":true}' NOT NULL,
	"ui_prefs" jsonb DEFAULT '{"theme":"bw","darkMode":"system","chatVerbose":false}' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "validations" (
	"id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"plan_id" text,
	"kind" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"result" text,
	"verdict" "validation_verdict",
	"items" jsonb,
	"attempt" integer DEFAULT 1 NOT NULL,
	"automatic" boolean DEFAULT false NOT NULL,
	"validator_agent_id" integer,
	"validator_execution_generation" integer DEFAULT 0 NOT NULL,
	"assignment_todo_id" text,
	"commit_sha" text,
	"plan_approval_notified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "verifications" (
	"id" text PRIMARY KEY,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflow_roles" (
	"workflow_id" text,
	"role_id" text,
	CONSTRAINT "workflow_roles_pkey" PRIMARY KEY("workflow_id","role_id")
);
--> statement-breakpoint
CREATE TABLE "workflows" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"coordinator_role_id" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"is_goal_workflow" boolean DEFAULT false NOT NULL,
	"is_collab_workflow" boolean DEFAULT false NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"agent_overrides" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"search_vec" tsvector GENERATED ALWAYS AS (setweight(to_tsvector('english', coalesce(name, '')), 'A') || setweight(to_tsvector('english', coalesce(description, '')), 'B')) STORED,
	CONSTRAINT "workflows_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "workflows_goal_collab_exclusive" CHECK (NOT ("is_goal_workflow" AND "is_collab_workflow"))
);
--> statement-breakpoint
CREATE INDEX "accounts_slug_idx" ON "accounts" ("slug");--> statement-breakpoint
CREATE INDEX "agent_rules_project_order_idx" ON "agent_rules" ("project_id","position","id");--> statement-breakpoint
CREATE INDEX "agent_rules_project_enabled_idx" ON "agent_rules" ("project_id","enabled");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_rules_source_memory_uidx" ON "agent_rules" ("source_memory_id") WHERE "source_memory_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "agents_task_id_idx" ON "agents" ("task_id");--> statement-breakpoint
CREATE INDEX "agents_task_id_order_idx" ON "agents" ("task_id","id" NULLS FIRST);--> statement-breakpoint
CREATE INDEX "agents_task_live_idx" ON "agents" ("task_id","id") WHERE "pid" IS NOT NULL OR "state" NOT IN ('unknown', 'errored');--> statement-breakpoint
CREATE INDEX "agents_runtime_quota_blocked_idx" ON "agents" ("runtime_id","runtime_quota_reset_at") WHERE "runtime_quota_reset_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "agents_scheduler_quota_resume_candidates_idx" ON "agents" ("id") WHERE "state" = 'errored' AND "runtime_quota_reset_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "agents_runtime_live_capacity_idx" ON "agents" ("runtime_id") WHERE "state" IN ('idle', 'working', 'blocked', 'dreaming');--> statement-breakpoint
CREATE INDEX "agents_runtime_auto_resume_idx" ON "agents" ("runtime_id","id") WHERE "state" = 'unknown'
        AND "session_id" IS NOT NULL
        AND "intentional_stop_at" IS NULL
        AND "stop_reason" IS NULL
        AND "shutdown_requested_at" IS NULL
        AND "dreaming_requested_at" IS NULL
        AND "error_type" IS DISTINCT FROM 'nudge_loop'
        AND "error_type" IS DISTINCT FROM 'execution_repo_invalidated';--> statement-breakpoint
CREATE INDEX "agents_runtime_fork_cleanup_idx" ON "agents" ("runtime_id","id") WHERE "fork_cleanup_attempt_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "agents_runtime_execution_invalidated_idx" ON "agents" ("runtime_id","id") WHERE "error_type" = 'execution_repo_invalidated';--> statement-breakpoint
CREATE INDEX "agents_execution_project_id_idx" ON "agents" ("execution_project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agents_task_wire_name_unique" ON "agents" ("task_id","wire_name");--> statement-breakpoint
CREATE INDEX "artifacts_task_id_idx" ON "artifacts" ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "artifacts_task_seq_uidx" ON "artifacts" ("task_id","seq") WHERE "seq" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "artifacts_task_running_ci_idx" ON "artifacts" ("task_id","id") WHERE "type" = 'pr' AND jsonb_path_exists(
        "ref_data",
        '$.keyvalue() ? (((@.key like_regex "^ci_") && !(@.key like_regex "_err$") && @.value == "running") || (@.key == "merge_conflict" && @.value == "checking"))'
      );--> statement-breakpoint
CREATE INDEX "artifacts_task_code_latest_idx" ON "artifacts" ("task_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "type" IN ('commit', 'branch-pushed');--> statement-breakpoint
CREATE INDEX "artifacts_task_pr_latest_idx" ON "artifacts" ("task_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "type" = 'pr';--> statement-breakpoint
CREATE INDEX "credential_accounts_user_id_idx" ON "credential_accounts" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "credential_accounts_issuer_account_id_uidx" ON "credential_accounts" ("issuer","account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dev_task_terminal_notifications_target_uidx" ON "dev_task_terminal_notifications" ("target_task_id");--> statement-breakpoint
CREATE INDEX "dev_task_terminal_notifications_pending_idx" ON "dev_task_terminal_notifications" ("slack_delivered_at","coordinator_delivered_at");--> statement-breakpoint
CREATE UNIQUE INDEX "document_changelog_snapshot_version_uidx" ON "document_changelog" ("document_id_snapshot","document_version");--> statement-breakpoint
CREATE INDEX "document_changelog_project_document_created_idx" ON "document_changelog" ("project_id","document_seq","created_at");--> statement-breakpoint
CREATE INDEX "document_changelog_document_id_idx" ON "document_changelog" ("document_id");--> statement-breakpoint
CREATE INDEX "document_changelog_task_id_idx" ON "document_changelog" ("task_id");--> statement-breakpoint
CREATE INDEX "document_changelog_agent_id_idx" ON "document_changelog" ("agent_id");--> statement-breakpoint
CREATE INDEX "document_changelog_user_id_idx" ON "document_changelog" ("user_id");--> statement-breakpoint
CREATE INDEX "document_sections_document_position_idx" ON "document_sections" ("document_id","position");--> statement-breakpoint
CREATE INDEX "document_sections_search_vec_idx" ON "document_sections" USING gin ("search_vec");--> statement-breakpoint
CREATE UNIQUE INDEX "documents_project_seq_uidx" ON "documents" ("project_id","seq");--> statement-breakpoint
CREATE INDEX "documents_task_id_idx" ON "documents" ("task_id");--> statement-breakpoint
CREATE INDEX "documents_search_vec_idx" ON "documents" USING gin ("search_vec");--> statement-breakpoint
CREATE INDEX "events_task_id_idx" ON "events" ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "events_task_id_dedupe_key_uidx" ON "events" ("task_id","dedupe_key");--> statement-breakpoint
CREATE INDEX "events_agent_state_changed_latest_idx" ON "events" ("agent_id","created_at" DESC NULLS LAST) WHERE "event_type" = 'AgentStateChanged';--> statement-breakpoint
CREATE INDEX "events_mcp_tool_call_idx" ON "events" ("task_id","created_at") WHERE "event_type" = 'McpToolCall';--> statement-breakpoint
CREATE INDEX "events_chat_text_vec_idx" ON "events" USING gin (to_tsvector('english', coalesce(payload->>'text', ''))) WHERE "event_type" in ('UserChat', 'AgentMessage');--> statement-breakpoint
CREATE UNIQUE INDEX "external_identities_account_workspace_user_uidx" ON "external_identities" ("account_id","provider","external_workspace_id","external_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "external_identities_account_workspace_unc_user_uidx" ON "external_identities" ("account_id","provider","external_workspace_id","user_id");--> statement-breakpoint
CREATE INDEX "external_identities_account_user_id_idx" ON "external_identities" ("account_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "external_identity_claims_token_hash_uidx" ON "external_identity_claims" ("token_hash");--> statement-breakpoint
CREATE INDEX "external_identity_claims_account_external_user_idx" ON "external_identity_claims" ("account_id","provider","external_workspace_id","external_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "external_identity_claims_open_uidx" ON "external_identity_claims" ("account_id","provider","external_workspace_id","external_user_id") WHERE consumed_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "inbound_provider_files_dedupe_uidx" ON "inbound_provider_files" ("account_id","provider","external_workspace_id","task_id","external_file_id");--> statement-breakpoint
CREATE UNIQUE INDEX "inbound_provider_files_upload_uidx" ON "inbound_provider_files" ("upload_id") WHERE "upload_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "inbound_provider_files_artifact_uidx" ON "inbound_provider_files" ("artifact_id") WHERE "artifact_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "inbound_provider_files_status_updated_idx" ON "inbound_provider_files" ("status","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "inbound_provider_message_revisions_event_uidx" ON "inbound_provider_message_revisions" ("integration_id","provider_event_id");--> statement-breakpoint
CREATE INDEX "inbound_provider_message_revisions_due_idx" ON "inbound_provider_message_revisions" ("delivery_state","next_attempt_at","created_at","id");--> statement-breakpoint
CREATE INDEX "inbound_provider_message_revisions_lease_idx" ON "inbound_provider_message_revisions" ("lease_expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "inbound_provider_messages_source_uidx" ON "inbound_provider_messages" ("account_id","provider","external_workspace_id","channel_id","message_ts");--> statement-breakpoint
CREATE UNIQUE INDEX "inbound_provider_messages_marker_uidx" ON "inbound_provider_messages" ("marker_event_id");--> statement-breakpoint
CREATE INDEX "inbound_provider_messages_task_ref_idx" ON "inbound_provider_messages" ("task_id","source_ref_id");--> statement-breakpoint
CREATE INDEX "inbound_provider_messages_ack_due_idx" ON "inbound_provider_messages" ("ack_next_attempt_at","id") WHERE ack_next_attempt_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX "inbound_provider_messages_ack_open_idx" ON "inbound_provider_messages" ("id") WHERE ack_desired_reaction IS NOT NULL;--> statement-breakpoint
CREATE INDEX "invitations_organization_id_idx" ON "invitations" ("organization_id");--> statement-breakpoint
CREATE INDEX "members_organization_id_idx" ON "members" ("organization_id");--> statement-breakpoint
CREATE INDEX "members_user_id_idx" ON "members" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "memories_project_seq_uidx" ON "memories" ("project_id","seq");--> statement-breakpoint
CREATE INDEX "memories_project_id_idx" ON "memories" ("project_id");--> statement-breakpoint
CREATE INDEX "memories_kind_id_idx" ON "memories" ("kind_id");--> statement-breakpoint
CREATE INDEX "memories_task_id_idx" ON "memories" ("task_id");--> statement-breakpoint
CREATE INDEX "memories_migrated_to_rule_at_idx" ON "memories" ("migrated_to_rule_at") WHERE "migrated_to_rule_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "memories_description_vec_idx" ON "memories" USING gin ("description_vec");--> statement-breakpoint
CREATE INDEX "memory_changelog_memory_id_idx" ON "memory_changelog" ("memory_id");--> statement-breakpoint
CREATE INDEX "memory_changelog_task_id_idx" ON "memory_changelog" ("task_id");--> statement-breakpoint
CREATE INDEX "memory_chunk_neighbors_chunk_id_idx" ON "memory_chunk_neighbors" ("chunk_id");--> statement-breakpoint
CREATE UNIQUE INDEX "memory_chunks_memory_id_chunk_index_uidx" ON "memory_chunks" ("memory_id","chunk_index");--> statement-breakpoint
CREATE INDEX "memory_chunks_memory_id_idx" ON "memory_chunks" ("memory_id");--> statement-breakpoint
CREATE INDEX "memory_chunks_vector_ann_idx" ON "memory_chunks" USING hnsw ("vector" vector_cosine_ops);--> statement-breakpoint
CREATE INDEX "memory_chunks_text_vec_idx" ON "memory_chunks" USING gin ("text_vec");--> statement-breakpoint
CREATE UNIQUE INDEX "memory_connections_from_to_position_uidx" ON "memory_connections" ("from_memory","to_memory","position");--> statement-breakpoint
CREATE INDEX "memory_connections_from_idx" ON "memory_connections" ("from_memory");--> statement-breakpoint
CREATE INDEX "memory_connections_to_idx" ON "memory_connections" ("to_memory");--> statement-breakpoint
CREATE UNIQUE INDEX "memory_kinds_project_name_uidx" ON "memory_kinds" ("project_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "outbound_external_file_uploads_idempotency_uidx" ON "outbound_external_file_uploads" ("account_id","provider","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "outbound_external_file_uploads_external_file_uidx" ON "outbound_external_file_uploads" ("account_id","provider","external_file_id") WHERE "external_file_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "outbound_external_file_uploads_due_idx" ON "outbound_external_file_uploads" ("next_attempt_at","created_at","id");--> statement-breakpoint
CREATE INDEX "outbound_external_file_uploads_lease_idx" ON "outbound_external_file_uploads" ("lease_expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "outbound_external_messages_account_provider_message_uidx" ON "outbound_external_messages" ("account_id","provider","external_message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "outbound_external_messages_account_provider_idempotency_uidx" ON "outbound_external_messages" ("account_id","provider","idempotency_key") WHERE "idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "outbound_external_messages_agent_id_idx" ON "outbound_external_messages" ("agent_id");--> statement-breakpoint
CREATE INDEX "outbound_external_messages_ref_created_idx" ON "outbound_external_messages" ("external_ref_id","created_at");--> statement-breakpoint
CREATE INDEX "pending_agent_inputs_target_created_id_idx" ON "pending_agent_inputs" ("target_agent_id","created_at","id");--> statement-breakpoint
CREATE INDEX "pending_agent_inputs_task_id_idx" ON "pending_agent_inputs" ("task_id");--> statement-breakpoint
CREATE INDEX "pending_agent_inputs_dedup_idx" ON "pending_agent_inputs" ("target_agent_id","kind","worker_agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "pending_agent_inputs_notification_uidx" ON "pending_agent_inputs" ("notification_id") WHERE "notification_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "plans_task_id_idx" ON "plans" ("task_id");--> statement-breakpoint
CREATE INDEX "plans_task_cycle_idx" ON "plans" ("task_id","cycle");--> statement-breakpoint
CREATE INDEX "plans_task_created_id_idx" ON "plans" ("task_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "plans_content_vec_idx" ON "plans" USING gin ("content_vec");--> statement-breakpoint
CREATE UNIQUE INDEX "poll_guardrail_episodes_active_agent_uidx" ON "poll_guardrail_episodes" ("agent_id") WHERE "ended_at" IS NULL;--> statement-breakpoint
CREATE INDEX "poll_guardrail_episodes_due_idx" ON "poll_guardrail_episodes" ("interrupt_due_at") WHERE "ended_at" IS NULL AND "interrupt_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "poll_guardrail_episodes_task_audit_idx" ON "poll_guardrail_episodes" ("task_id","first_poll_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "poll_guardrail_episodes_resolved_age_idx" ON "poll_guardrail_episodes" ("ended_at") WHERE "ended_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "poll_guardrail_episodes_resolved_agent_rank_idx" ON "poll_guardrail_episodes" ("agent_id","ended_at" DESC NULLS LAST) WHERE "ended_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_api_keys_project_id_idx" ON "project_api_keys" ("project_id");--> statement-breakpoint
CREATE INDEX "project_api_keys_queue_id_idx" ON "project_api_keys" ("queue_id");--> statement-breakpoint
CREATE INDEX "project_api_keys_workflow_id_idx" ON "project_api_keys" ("workflow_id");--> statement-breakpoint
CREATE INDEX "project_command_guardrails_project_order_idx" ON "project_command_guardrails" ("project_id","position","id");--> statement-breakpoint
CREATE INDEX "project_command_guardrails_project_enabled_idx" ON "project_command_guardrails" ("project_id","enabled");--> statement-breakpoint
CREATE UNIQUE INDEX "project_integrations_project_provider_workspace_uidx" ON "project_integrations" ("project_id","provider","external_workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_links_source_target_uidx" ON "project_links" ("source_project_id","target_project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_mcp_servers_project_alias_uidx" ON "project_mcp_servers" ("project_id","alias");--> statement-breakpoint
CREATE INDEX "project_mcp_servers_project_id_idx" ON "project_mcp_servers" ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_members_project_user_uidx" ON "project_members" ("project_id","user_id");--> statement-breakpoint
CREATE INDEX "project_members_account_user_idx" ON "project_members" ("account_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "projects_account_slug_uidx" ON "projects" ("account_id","slug");--> statement-breakpoint
CREATE INDEX "projects_account_id_idx" ON "projects" ("account_id");--> statement-breakpoint
CREATE INDEX "queues_project_id_idx" ON "queues" ("project_id");--> statement-breakpoint
CREATE INDEX "queues_goal_task_id_idx" ON "queues" ("goal_task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "queues_goal_task_uidx" ON "queues" ("goal_task_id") WHERE kind = 'goal';--> statement-breakpoint
CREATE INDEX "roles_project_id_idx" ON "roles" ("project_id");--> statement-breakpoint
CREATE INDEX "roles_scope_project_id_idx" ON "roles" ("scope_project_id");--> statement-breakpoint
CREATE INDEX "roles_project_deleted_idx" ON "roles" ("project_id","deleted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "roles_project_name_active_uidx" ON "roles" ("project_id","name") WHERE "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "roles_search_vec_idx" ON "roles" USING gin ("search_vec");--> statement-breakpoint
CREATE INDEX "runtime_signal_receipts_runtime_created_idx" ON "runtime_signal_receipts" ("runtime_id","created_at" DESC NULLS LAST,"signal_id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "runtime_signal_receipts_completed_retention_idx" ON "runtime_signal_receipts" ("runtime_id","created_at","signal_id") WHERE "result" IN ('completed', 'processed');--> statement-breakpoint
CREATE INDEX "runtime_signal_receipts_reclaim_idx" ON "runtime_signal_receipts" ("result","lease_expires_at") WHERE "result" IN ('pending', 'leased');--> statement-breakpoint
CREATE INDEX "sessions_user_id_idx" ON "sessions" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_event_notices_target_purpose_uidx" ON "slack_event_notices" ("account_id","provider","external_workspace_id","channel_id","message_ts","purpose");--> statement-breakpoint
CREATE INDEX "slack_event_notices_due_idx" ON "slack_event_notices" ("next_attempt_at","created_at","id");--> statement-breakpoint
CREATE INDEX "slack_event_notices_lease_idx" ON "slack_event_notices" ("lease_expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_pending_dm_decisions_pending_uidx" ON "slack_pending_dm_decisions" ("integration_id","channel_id","external_user_id") WHERE resolution = 'pending';--> statement-breakpoint
CREATE INDEX "slack_pending_dm_decisions_picker_due_idx" ON "slack_pending_dm_decisions" ("picker_next_attempt_at","id") WHERE picker_next_attempt_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX "slack_pending_dm_decisions_activation_due_idx" ON "slack_pending_dm_decisions" ("activation_next_attempt_at","id") WHERE activation_next_attempt_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX "slack_pending_dm_decisions_expiry_idx" ON "slack_pending_dm_decisions" ("expires_at") WHERE resolution = 'pending';--> statement-breakpoint
CREATE INDEX "slack_pending_dm_decisions_scrubbed_idx" ON "slack_pending_dm_decisions" ("scrubbed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_pending_dm_messages_claim_uidx" ON "slack_pending_dm_messages" ("integration_id","channel_id","message_ts");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_pending_dm_messages_sequence_uidx" ON "slack_pending_dm_messages" ("decision_id","sequence");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_pending_dm_messages_activated_uidx" ON "slack_pending_dm_messages" ("activated_provider_message_id") WHERE activated_provider_message_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "slack_task_notifications_task_uidx" ON "slack_task_notifications" ("task_id");--> statement-breakpoint
CREATE INDEX "slack_task_notifications_due_idx" ON "slack_task_notifications" ("next_attempt_at","created_at","id");--> statement-breakpoint
CREATE INDEX "slack_task_notifications_lease_idx" ON "slack_task_notifications" ("lease_expires_at");--> statement-breakpoint
CREATE INDEX "task_card_changes_task_idx" ON "task_card_changes" ("project_id","task_id","card_change_seq");--> statement-breakpoint
CREATE INDEX "task_command_receipts_task_id_idx" ON "task_command_receipts" ("task_id");--> statement-breakpoint
CREATE INDEX "task_effects_pending_claim_idx" ON "task_effects" ("state","available_at","id") WHERE "state" = 'pending';--> statement-breakpoint
CREATE INDEX "task_effects_pending_kind_claim_idx" ON "task_effects" ("state","effect_kind","available_at","id") WHERE "state" = 'pending';--> statement-breakpoint
CREATE INDEX "task_effects_task_id_idx" ON "task_effects" ("task_id");--> statement-breakpoint
CREATE INDEX "task_effects_task_pending_runtime_input_idx" ON "task_effects" ("task_id","id") WHERE "effect_kind" = 'runtime_input' AND "state" IN ('pending', 'leased', 'ambiguous');--> statement-breakpoint
CREATE INDEX "task_effects_lease_expires_at_idx" ON "task_effects" ("state","lease_expires_at","id") WHERE "state" = 'leased';--> statement-breakpoint
CREATE UNIQUE INDEX "task_external_ref_audit_facts_live_identity_uidx" ON "task_external_ref_audit_facts" ("account_id","provider","external_id") WHERE external_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_external_ref_audit_facts_identity_retention_idx" ON "task_external_ref_audit_facts" ("identity_retain_until") WHERE external_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_external_ref_audit_facts_task_idx" ON "task_external_ref_audit_facts" ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_external_refs_account_provider_external_uidx" ON "task_external_refs" ("account_id","provider","external_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_external_refs_active_breakout_uidx" ON "task_external_refs" ("task_id","owner_user_id") WHERE provider = 'slack' AND kind = 'breakout' AND closed_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "task_external_refs_active_unc_breakout_uidx" ON "task_external_refs" ("task_id") WHERE provider = 'unc' AND kind = 'unc_breakout' AND closed_at IS NULL;--> statement-breakpoint
CREATE INDEX "task_external_refs_status_idx" ON "task_external_refs" ("status_set_at") WHERE status_text IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_initial_assignment_intents_task_id_idx" ON "task_initial_assignment_intents" ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_scheduler_claims_open_task_kind_uidx" ON "task_scheduler_claims" ("task_id","kind") WHERE "status" IN ('claimed', 'handoff');--> statement-breakpoint
CREATE UNIQUE INDEX "task_scheduler_claims_queue_slot_uidx" ON "task_scheduler_claims" ("queue_id","slot_key") WHERE "status" IN ('claimed', 'handoff');--> statement-breakpoint
CREATE INDEX "task_scheduler_claims_expiry_idx" ON "task_scheduler_claims" ("status","expires_at","id") WHERE "status" = 'claimed';--> statement-breakpoint
CREATE INDEX "task_scheduler_claims_runtime_open_idx" ON "task_scheduler_claims" ("runtime_id","status","expires_at","id") WHERE "status" IN ('claimed', 'handoff');--> statement-breakpoint
CREATE INDEX "task_scheduler_claims_queue_open_idx" ON "task_scheduler_claims" ("queue_id","runtime_id","status","expires_at","id") WHERE "status" IN ('claimed', 'handoff');--> statement-breakpoint
CREATE INDEX "task_states_phase_idx" ON "task_states" ("phase");--> statement-breakpoint
CREATE INDEX "task_states_unhealthy_idx" ON "task_states" ("health") WHERE "health" <> 'healthy';--> statement-breakpoint
CREATE UNIQUE INDEX "task_transitions_task_command_uidx" ON "task_transitions" ("task_id","command_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_transitions_task_revision_uidx" ON "task_transitions" ("task_id","revision");--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_project_number_uidx" ON "tasks" ("project_id","number");--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_manager_per_user_uidx" ON "tasks" ("project_id","created_by") WHERE kind = 'manager';--> statement-breakpoint
CREATE INDEX "tasks_project_id_idx" ON "tasks" ("project_id");--> statement-breakpoint
CREATE INDEX "tasks_related_idx" ON "tasks" ("related_task_id");--> statement-breakpoint
CREATE INDEX "tasks_queue_scheduler_members_idx" ON "tasks" ("queue_id","queue_released_at" DESC,"id");--> statement-breakpoint
CREATE INDEX "tasks_queue_scheduler_dispatch_idx" ON "tasks" ("queue_id","queue_position","id","next_run_at") WHERE "queue_position" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_scheduler_queue_release_candidates_idx" ON "tasks" ("id","queue_id") WHERE "queue_released_at" IS NULL AND "queue_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_scheduler_ci_notification_candidates_idx" ON "tasks" ("id") WHERE "ci_green_notified_at" IS NULL;--> statement-breakpoint
CREATE INDEX "tasks_goal_task_id_idx" ON "tasks" ("goal_task_id");--> statement-breakpoint
CREATE INDEX "tasks_project_card_change_seq_idx" ON "tasks" ("project_id","card_change_seq");--> statement-breakpoint
CREATE INDEX "tasks_search_vec_idx" ON "tasks" USING gin ("search_vec");--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_api_key_external_id_uidx" ON "tasks" ("api_key_id","external_id") WHERE external_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "todos_task_id_idx" ON "todos" ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "todos_task_seq_uidx" ON "todos" ("task_id","seq");--> statement-breakpoint
CREATE INDEX "todos_task_kind_completed_created_idx" ON "todos" ("task_id","kind","completed","created_at");--> statement-breakpoint
CREATE INDEX "todos_open_user_question_idx" ON "todos" ("target_user") WHERE "completed" = false AND "kind" = 'question' AND "target_type" = 'user';--> statement-breakpoint
CREATE INDEX "todos_task_open_user_question_idx" ON "todos" ("task_id","id") WHERE "completed" = false AND "kind" = 'question' AND "target_type" = 'user';--> statement-breakpoint
CREATE INDEX "todos_linked_todo_id_idx" ON "todos" ("linked_todo_id");--> statement-breakpoint
CREATE UNIQUE INDEX "todos_open_slack_question_ref_uidx" ON "todos" ("task_id",("webhook_comment_ref"->>'refId')) WHERE "completed" = false AND "kind" = 'question';--> statement-breakpoint
CREATE INDEX "ui_membership_invalidations_account_user_idx" ON "ui_membership_invalidations" ("account_id","user_id");--> statement-breakpoint
CREATE INDEX "uploads_project_task_idx" ON "uploads" ("project_id","task_id");--> statement-breakpoint
CREATE INDEX "uploads_project_draft_idx" ON "uploads" ("project_id","draft_id");--> statement-breakpoint
CREATE INDEX "user_api_tokens_user_id_idx" ON "user_api_tokens" ("user_id");--> statement-breakpoint
CREATE INDEX "user_api_tokens_account_id_idx" ON "user_api_tokens" ("account_id");--> statement-breakpoint
CREATE INDEX "user_api_tokens_project_id_idx" ON "user_api_tokens" ("project_id");--> statement-breakpoint
CREATE INDEX "user_push_subscriptions_user_id_idx" ON "user_push_subscriptions" ("user_id");--> statement-breakpoint
CREATE INDEX "users_name_idx" ON "users" ("name");--> statement-breakpoint
CREATE INDEX "validations_task_id_idx" ON "validations" ("task_id");--> statement-breakpoint
CREATE INDEX "validations_plan_id_idx" ON "validations" ("plan_id");--> statement-breakpoint
CREATE INDEX "validations_assignment_todo_idx" ON "validations" ("assignment_todo_id");--> statement-breakpoint
CREATE INDEX "validations_task_completed_code_latest_idx" ON "validations" ("task_id","completed_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "kind" = 'code' AND "status" = 'completed' AND "completed_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "workflows_project_id_idx" ON "workflows" ("project_id");--> statement-breakpoint
CREATE INDEX "workflows_project_deleted_idx" ON "workflows" ("project_id","deleted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "workflows_project_name_active_uidx" ON "workflows" ("project_id","name") WHERE "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "workflows_search_vec_idx" ON "workflows" USING gin ("search_vec");--> statement-breakpoint
ALTER TABLE "agent_rules" ADD CONSTRAINT "agent_rules_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_rules" ADD CONSTRAINT "agent_rules_source_memory_id_memories_id_fkey" FOREIGN KEY ("source_memory_id") REFERENCES "memories"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_role_id_roles_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_execution_project_id_projects_id_fkey" FOREIGN KEY ("execution_project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "credential_accounts" ADD CONSTRAINT "credential_accounts_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" ADD CONSTRAINT "dev_task_terminal_notifications_target_task_id_tasks_id_fkey" FOREIGN KEY ("target_task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" ADD CONSTRAINT "dev_task_terminal_notifications_source_task_id_tasks_id_fkey" FOREIGN KEY ("source_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" ADD CONSTRAINT "dev_task_terminal_notifications_mBoG7CkvEl90_fkey" FOREIGN KEY ("source_ref_id") REFERENCES "task_external_refs"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" ADD CONSTRAINT "dev_task_terminal_notifications_zcruzyireLSp_fkey" FOREIGN KEY ("source_coordinator_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_changelog" ADD CONSTRAINT "document_changelog_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_changelog" ADD CONSTRAINT "document_changelog_document_id_documents_id_fkey" FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_changelog" ADD CONSTRAINT "document_changelog_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_changelog" ADD CONSTRAINT "document_changelog_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_changelog" ADD CONSTRAINT "document_changelog_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_sections" ADD CONSTRAINT "document_sections_document_id_documents_id_fkey" FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_sections" ADD CONSTRAINT "document_sections_updated_by_agent_id_agents_id_fkey" FOREIGN KEY ("updated_by_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_created_by_agent_id_agents_id_fkey" FOREIGN KEY ("created_by_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_updated_by_agent_id_agents_id_fkey" FOREIGN KEY ("updated_by_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_conversation_ref_id_task_external_refs_id_fkey" FOREIGN KEY ("conversation_ref_id") REFERENCES "task_external_refs"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "external_identities" ADD CONSTRAINT "external_identities_mapped_by_user_id_users_id_fkey" FOREIGN KEY ("mapped_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "external_identities" ADD CONSTRAINT "external_identities_account_member_fkey" FOREIGN KEY ("account_id","user_id") REFERENCES "members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "external_identity_claims" ADD CONSTRAINT "external_identity_claims_consumed_by_user_id_users_id_fkey" FOREIGN KEY ("consumed_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "external_identity_claims" ADD CONSTRAINT "external_identity_claims_integration_fkey" FOREIGN KEY ("account_id","project_id","integration_id") REFERENCES "project_integrations"("account_id","project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "inbound_provider_files" ADD CONSTRAINT "inbound_provider_files_integration_fkey" FOREIGN KEY ("account_id","project_id","integration_id") REFERENCES "project_integrations"("account_id","project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "inbound_provider_files" ADD CONSTRAINT "inbound_provider_files_project_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "inbound_provider_files" ADD CONSTRAINT "inbound_provider_files_upload_fkey" FOREIGN KEY ("project_id","task_id","upload_id") REFERENCES "uploads"("project_id","task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "inbound_provider_files" ADD CONSTRAINT "inbound_provider_files_artifact_fkey" FOREIGN KEY ("task_id","artifact_id") REFERENCES "artifacts"("task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "inbound_provider_message_revisions" ADD CONSTRAINT "inbound_provider_message_revisions_B5an4RPDSEoJ_fkey" FOREIGN KEY ("target_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "inbound_provider_message_revisions" ADD CONSTRAINT "inbound_provider_message_revisions_integration_fkey" FOREIGN KEY ("account_id","project_id","integration_id") REFERENCES "project_integrations"("account_id","project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "inbound_provider_message_revisions" ADD CONSTRAINT "inbound_provider_message_revisions_message_fkey" FOREIGN KEY ("account_id","project_id","task_id","message_id") REFERENCES "inbound_provider_messages"("account_id","project_id","task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "inbound_provider_message_revisions" ADD CONSTRAINT "inbound_provider_message_revisions_correction_event_fkey" FOREIGN KEY ("task_id","correction_event_id") REFERENCES "events"("task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD CONSTRAINT "inbound_provider_messages_address_role_id_roles_id_fkey" FOREIGN KEY ("address_role_id") REFERENCES "roles"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD CONSTRAINT "inbound_provider_messages_address_agent_id_agents_id_fkey" FOREIGN KEY ("address_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD CONSTRAINT "inbound_provider_messages_integration_fkey" FOREIGN KEY ("account_id","project_id","integration_id") REFERENCES "project_integrations"("account_id","project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD CONSTRAINT "inbound_provider_messages_source_ref_fkey" FOREIGN KEY ("account_id","project_id","task_id","source_ref_id") REFERENCES "task_external_refs"("account_id","project_id","task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD CONSTRAINT "inbound_provider_messages_marker_event_fkey" FOREIGN KEY ("task_id","marker_event_id") REFERENCES "events"("task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_organization_id_accounts_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_inviter_id_users_id_fkey" FOREIGN KEY ("inviter_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "manager_first_start_attempts" ADD CONSTRAINT "manager_first_start_attempts_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "manager_first_start_attempts" ADD CONSTRAINT "manager_first_start_attempts_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "members" ADD CONSTRAINT "members_organization_id_accounts_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "members" ADD CONSTRAINT "members_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_kind_id_memory_kinds_id_fkey" FOREIGN KEY ("kind_id") REFERENCES "memory_kinds"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_created_by_agent_id_agents_id_fkey" FOREIGN KEY ("created_by_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "memory_changelog" ADD CONSTRAINT "memory_changelog_memory_id_memories_id_fkey" FOREIGN KEY ("memory_id") REFERENCES "memories"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "memory_changelog" ADD CONSTRAINT "memory_changelog_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "memory_changelog" ADD CONSTRAINT "memory_changelog_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "memory_chunk_neighbors" ADD CONSTRAINT "memory_chunk_neighbors_chunk_id_memory_chunks_id_fkey" FOREIGN KEY ("chunk_id") REFERENCES "memory_chunks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_chunk_neighbors" ADD CONSTRAINT "memory_chunk_neighbors_neighbor_chunk_id_memory_chunks_id_fkey" FOREIGN KEY ("neighbor_chunk_id") REFERENCES "memory_chunks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_chunks" ADD CONSTRAINT "memory_chunks_memory_id_memories_id_fkey" FOREIGN KEY ("memory_id") REFERENCES "memories"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_connections" ADD CONSTRAINT "memory_connections_from_memory_memories_id_fkey" FOREIGN KEY ("from_memory") REFERENCES "memories"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_connections" ADD CONSTRAINT "memory_connections_to_memory_memories_id_fkey" FOREIGN KEY ("to_memory") REFERENCES "memories"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_kinds" ADD CONSTRAINT "memory_kinds_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "outbound_external_file_uploads" ADD CONSTRAINT "outbound_external_file_uploads_integration_fkey" FOREIGN KEY ("account_id","project_id","integration_id") REFERENCES "project_integrations"("account_id","project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "outbound_external_file_uploads" ADD CONSTRAINT "outbound_external_file_uploads_ref_fkey" FOREIGN KEY ("account_id","project_id","task_id","external_ref_id") REFERENCES "task_external_refs"("account_id","project_id","task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "outbound_external_file_uploads" ADD CONSTRAINT "outbound_external_file_uploads_artifact_fkey" FOREIGN KEY ("task_id","artifact_id") REFERENCES "artifacts"("task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "outbound_external_messages" ADD CONSTRAINT "outbound_external_messages_ref_fkey" FOREIGN KEY ("account_id","project_id","task_id","external_ref_id") REFERENCES "task_external_refs"("account_id","project_id","task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "outbound_external_messages" ADD CONSTRAINT "outbound_external_messages_integration_fkey" FOREIGN KEY ("account_id","project_id","integration_id") REFERENCES "project_integrations"("account_id","project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "outbound_external_messages" ADD CONSTRAINT "outbound_external_messages_agent_fkey" FOREIGN KEY ("task_id","agent_id") REFERENCES "agents"("task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD CONSTRAINT "pending_agent_inputs_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD CONSTRAINT "pending_agent_inputs_target_agent_id_agents_id_fkey" FOREIGN KEY ("target_agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD CONSTRAINT "pending_agent_inputs_worker_agent_id_agents_id_fkey" FOREIGN KEY ("worker_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "plans" ADD CONSTRAINT "plans_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "poll_guardrail_episodes" ADD CONSTRAINT "poll_guardrail_episodes_task_agent_fkey" FOREIGN KEY ("task_id","agent_id") REFERENCES "agents"("task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_api_keys" ADD CONSTRAINT "project_api_keys_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_api_keys" ADD CONSTRAINT "project_api_keys_queue_id_queues_id_fkey" FOREIGN KEY ("queue_id") REFERENCES "queues"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_api_keys" ADD CONSTRAINT "project_api_keys_workflow_id_workflows_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_api_keys" ADD CONSTRAINT "project_api_keys_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_command_guardrails" ADD CONSTRAINT "project_command_guardrails_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD CONSTRAINT "project_integrations_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD CONSTRAINT "project_integrations_account_project_fkey" FOREIGN KEY ("account_id","project_id") REFERENCES "projects"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD CONSTRAINT "project_integrations_project_queue_fkey" FOREIGN KEY ("project_id","queue_id") REFERENCES "queues"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD CONSTRAINT "project_integrations_project_workflow_fkey" FOREIGN KEY ("project_id","workflow_id") REFERENCES "workflows"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_links" ADD CONSTRAINT "project_links_source_account_fkey" FOREIGN KEY ("account_id","source_project_id") REFERENCES "projects"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_links" ADD CONSTRAINT "project_links_target_account_fkey" FOREIGN KEY ("account_id","target_project_id") REFERENCES "projects"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_mcp_oauth_tokens" ADD CONSTRAINT "project_mcp_oauth_tokens_server_id_project_mcp_servers_id_fkey" FOREIGN KEY ("server_id") REFERENCES "project_mcp_servers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_mcp_servers" ADD CONSTRAINT "project_mcp_servers_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_members" ADD CONSTRAINT "project_members_account_project_fkey" FOREIGN KEY ("account_id","project_id") REFERENCES "projects"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_members" ADD CONSTRAINT "project_members_account_member_fkey" FOREIGN KEY ("account_id","user_id") REFERENCES "members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_task_card_counters" ADD CONSTRAINT "project_task_card_counters_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "queues" ADD CONSTRAINT "queues_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "queues" ADD CONSTRAINT "queues_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "queues" ADD CONSTRAINT "queues_goal_task_id_tasks_id_fkey" FOREIGN KEY ("goal_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "queues" ADD CONSTRAINT "queues_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "roles" ADD CONSTRAINT "roles_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "roles" ADD CONSTRAINT "roles_scope_project_id_projects_id_fkey" FOREIGN KEY ("scope_project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "runtime_signal_receipt_retention" ADD CONSTRAINT "runtime_signal_receipt_retention_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runtime_signal_receipts" ADD CONSTRAINT "runtime_signal_receipts_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_active_organization_id_accounts_id_fkey" FOREIGN KEY ("active_organization_id") REFERENCES "accounts"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_event_notices" ADD CONSTRAINT "slack_event_notices_integration_fkey" FOREIGN KEY ("account_id","project_id","integration_id") REFERENCES "project_integrations"("account_id","project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_event_notices" ADD CONSTRAINT "slack_event_notices_project_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_event_notices" ADD CONSTRAINT "slack_event_notices_source_ref_fkey" FOREIGN KEY ("account_id","project_id","task_id","source_ref_id") REFERENCES "task_external_refs"("account_id","project_id","task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD CONSTRAINT "slack_pending_dm_decisions_integration_fkey" FOREIGN KEY ("account_id","project_id","integration_id") REFERENCES "project_integrations"("account_id","project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD CONSTRAINT "slack_pending_dm_decisions_member_fkey" FOREIGN KEY ("account_id","user_id") REFERENCES "members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD CONSTRAINT "slack_pending_dm_decisions_resolved_ref_fkey" FOREIGN KEY ("resolved_ref_id") REFERENCES "task_external_refs"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD CONSTRAINT "slack_pending_dm_decisions_resolved_task_fkey" FOREIGN KEY ("resolved_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_messages" ADD CONSTRAINT "slack_pending_dm_messages_integration_fkey" FOREIGN KEY ("account_id","project_id","integration_id") REFERENCES "project_integrations"("account_id","project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_messages" ADD CONSTRAINT "slack_pending_dm_messages_decision_fkey" FOREIGN KEY ("account_id","project_id","decision_id") REFERENCES "slack_pending_dm_decisions"("account_id","project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_task_notifications" ADD CONSTRAINT "slack_task_notifications_integration_fkey" FOREIGN KEY ("account_id","project_id","integration_id") REFERENCES "project_integrations"("account_id","project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_task_notifications" ADD CONSTRAINT "slack_task_notifications_project_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_task_notifications" ADD CONSTRAINT "slack_task_notifications_source_ref_fkey" FOREIGN KEY ("account_id","project_id","task_id","source_ref_id") REFERENCES "task_external_refs"("account_id","project_id","task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_card_changes" ADD CONSTRAINT "task_card_changes_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_command_receipts" ADD CONSTRAINT "task_command_receipts_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_effects" ADD CONSTRAINT "task_effects_transition_id_task_transitions_id_fkey" FOREIGN KEY ("transition_id") REFERENCES "task_transitions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_effects" ADD CONSTRAINT "task_effects_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_external_ref_audit_facts" ADD CONSTRAINT "task_external_ref_audit_facts_account_project_fkey" FOREIGN KEY ("account_id","project_id") REFERENCES "projects"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_external_refs" ADD CONSTRAINT "task_external_refs_account_project_fkey" FOREIGN KEY ("account_id","project_id") REFERENCES "projects"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_external_refs" ADD CONSTRAINT "task_external_refs_project_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_external_refs" ADD CONSTRAINT "task_external_refs_owner_member_fkey" FOREIGN KEY ("account_id","owner_user_id") REFERENCES "members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_initial_assignment_intents" ADD CONSTRAINT "task_initial_assignment_intents_duNIih9IDxfh_fkey" FOREIGN KEY ("transition_id") REFERENCES "task_transitions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_initial_assignment_intents" ADD CONSTRAINT "task_initial_assignment_intents_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_initial_assignment_intents" ADD CONSTRAINT "task_initial_assignment_intents_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_plan_cycle_claims" ADD CONSTRAINT "task_plan_cycle_claims_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_scheduler_claims" ADD CONSTRAINT "task_scheduler_claims_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_scheduler_claims" ADD CONSTRAINT "task_scheduler_claims_plan_id_plans_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "plans"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_scheduler_claims" ADD CONSTRAINT "task_scheduler_claims_project_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_scheduler_claims" ADD CONSTRAINT "task_scheduler_claims_project_queue_fkey" FOREIGN KEY ("project_id","queue_id") REFERENCES "queues"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_states" ADD CONSTRAINT "task_states_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_states" ADD CONSTRAINT "task_states_current_plan_id_plans_id_fkey" FOREIGN KEY ("current_plan_id") REFERENCES "plans"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_states" ADD CONSTRAINT "task_states_active_plan_validation_id_validations_id_fkey" FOREIGN KEY ("active_plan_validation_id") REFERENCES "validations"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_states" ADD CONSTRAINT "task_states_active_code_validation_id_validations_id_fkey" FOREIGN KEY ("active_code_validation_id") REFERENCES "validations"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_transitions" ADD CONSTRAINT "task_transitions_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_transitions" ADD CONSTRAINT "task_transitions_event_id_events_id_fkey" FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_workflow_id_workflows_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_api_key_id_project_api_keys_id_fkey" FOREIGN KEY ("api_key_id") REFERENCES "project_api_keys"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_project_integration_id_fkey" FOREIGN KEY ("project_id","integration_id") REFERENCES "project_integrations"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_related_task_id_fkey" FOREIGN KEY ("related_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_queue_id_fkey" FOREIGN KEY ("queue_id") REFERENCES "queues"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_goal_task_id_fkey" FOREIGN KEY ("goal_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "todos" ADD CONSTRAINT "todos_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "todos" ADD CONSTRAINT "todos_answered_by_user_id_users_id_fkey" FOREIGN KEY ("answered_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "todos" ADD CONSTRAINT "todos_created_by_agent_id_agents_id_fkey" FOREIGN KEY ("created_by_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "todos" ADD CONSTRAINT "todos_target_agent_id_agents_id_fkey" FOREIGN KEY ("target_agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "todos" ADD CONSTRAINT "todos_target_user_id_users_id_fkey" FOREIGN KEY ("target_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "todos" ADD CONSTRAINT "todos_parent_todo_id_fkey" FOREIGN KEY ("parent_todo_id") REFERENCES "todos"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "todos" ADD CONSTRAINT "todos_linked_todo_id_fkey" FOREIGN KEY ("linked_todo_id") REFERENCES "todos"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_uploaded_by_users_id_fkey" FOREIGN KEY ("uploaded_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "user_api_tokens" ADD CONSTRAINT "user_api_tokens_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_api_tokens" ADD CONSTRAINT "user_api_tokens_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_api_tokens" ADD CONSTRAINT "user_api_tokens_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_api_tokens" ADD CONSTRAINT "user_api_tokens_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_project_runtime_prefs" ADD CONSTRAINT "user_project_runtime_prefs_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_project_runtime_prefs" ADD CONSTRAINT "user_project_runtime_prefs_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_push_subscriptions" ADD CONSTRAINT "user_push_subscriptions_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_plan_id_plans_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "plans"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_validator_agent_id_agents_id_fkey" FOREIGN KEY ("validator_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "workflow_roles" ADD CONSTRAINT "workflow_roles_workflow_id_workflows_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflow_roles" ADD CONSTRAINT "workflow_roles_role_id_roles_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_coordinator_role_id_roles_id_fkey" FOREIGN KEY ("coordinator_role_id") REFERENCES "roles"("id") ON DELETE RESTRICT;