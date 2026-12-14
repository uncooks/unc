CREATE EXTENSION IF NOT EXISTS vector;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_ts_dict WHERE dictname = 'unc_simple_dict') THEN
    CREATE TEXT SEARCH DICTIONARY public.unc_simple_dict (TEMPLATE = pg_catalog.simple, STOPWORDS = english);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_ts_config WHERE cfgname = 'unc_simple') THEN
    CREATE TEXT SEARCH CONFIGURATION public.unc_simple (COPY = pg_catalog.simple);
    ALTER TEXT SEARCH CONFIGURATION public.unc_simple
      ALTER MAPPING FOR asciiword, asciihword, hword_asciipart, word, hword, hword_part, numword, numhword, hword_numpart
      WITH public.unc_simple_dict;
  END IF;
END
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION unc_split_identifiers(t text) RETURNS text AS $$
  SELECT regexp_replace(
    regexp_replace(
      regexp_replace(t, '[/.]+', ' ', 'g'),
      '([a-z0-9])([A-Z])', '\1 \2', 'g'),
    '([A-Z])([A-Z][a-z])', '\1 \2', 'g');
$$ LANGUAGE SQL IMMUTABLE;--> statement-breakpoint
CREATE OR REPLACE FUNCTION unc_tsvector_join(a tsvector, b tsvector) RETURNS tsvector AS $$
  SELECT ts_delete(a || '''unc gap'':100'::tsvector || b, 'unc gap');
$$ LANGUAGE SQL IMMUTABLE;--> statement-breakpoint
CREATE OR REPLACE FUNCTION unc_search_vec(t text) RETURNS tsvector AS $$
  SELECT CASE WHEN split.s = t
    THEN public.unc_tsvector_join(to_tsvector('english', t), to_tsvector('public.unc_simple', t))
    ELSE public.unc_tsvector_join(
      public.unc_tsvector_join(
        public.unc_tsvector_join(to_tsvector('english', t), to_tsvector('english', split.s)),
        to_tsvector('public.unc_simple', t)),
      to_tsvector('public.unc_simple', split.s))
  END
  FROM (SELECT public.unc_split_identifiers(t) AS s) AS split;
$$ LANGUAGE SQL IMMUTABLE;--> statement-breakpoint
CREATE TYPE "account_integration_disabled_reason" AS ENUM('uninstalled', 'revoked', 'disconnected');--> statement-breakpoint
CREATE TYPE "integration_access_mode" AS ENUM('all_projects', 'selected_projects');--> statement-breakpoint
CREATE TYPE "integration_attachment_status" AS ENUM('pending', 'stored', 'failed');--> statement-breakpoint
CREATE TYPE "integration_decision" AS ENUM('created', 'followup', 'deduped', 'ignored', 'refused', 'action', 'awaiting_decision', 'awaiting_identity');--> statement-breakpoint
CREATE TYPE "integration_delivery_status" AS ENUM('pending', 'held', 'awaiting_decision', 'awaiting_identity', 'settled');--> statement-breakpoint
CREATE TYPE "integration_disabled_reason" AS ENUM('uninstalled', 'revoked', 'disconnected', 'project_deleted', 'access_revoked');--> statement-breakpoint
CREATE TYPE "integration_event_class" AS ENUM('fresh', 'input_mutation', 'capability_press', 'state_fact', 'provider_state_fact');--> statement-breakpoint
CREATE TYPE "integration_provider" AS ENUM('slack', 'mcp', 'gitlab_instance', 'github_app', 'gitlab_bot');--> statement-breakpoint
CREATE TYPE "integration_subject_handoff" AS ENUM('none', 'awaiting_original', 'awaiting_decision', 'awaiting_identity', 'awaiting_first_start', 'routed');--> statement-breakpoint
CREATE TYPE "loop_action" AS ENUM('create', 'follow_up');--> statement-breakpoint
CREATE TYPE "memory_changelog_status" AS ENUM('pending', 'applied', 'discarded');--> statement-breakpoint
CREATE TYPE "memory_stage_status" AS ENUM('pending', 'conflict', 'applied', 'discarded');--> statement-breakpoint
CREATE TYPE "project_serial_kind" AS ENUM('task', 'plan', 'result', 'validation', 'observation', 'document', 'wireframe');--> statement-breakpoint
CREATE TYPE "task_channel_privacy" AS ENUM('public', 'private');--> statement-breakpoint
CREATE TYPE "task_channel_status" AS ENUM('pending', 'active', 'closed');--> statement-breakpoint
CREATE TYPE "task_participant_role" AS ENUM('owner', 'participant');--> statement-breakpoint
CREATE TYPE "task_source" AS ENUM('user', 'slack', 'github', 'gitlab', 'webhook', 'schedule');--> statement-breakpoint
CREATE TYPE "task_subscription_purpose" AS ENUM('continuation', 'dedupe');--> statement-breakpoint
CREATE TYPE "task_subscription_status" AS ENUM('open', 'reopenable', 'pending_root', 'closed');--> statement-breakpoint
CREATE TYPE "validation_effort" AS ENUM('off', 'light', 'medium', 'full');--> statement-breakpoint
CREATE SEQUENCE "public"."mcp_config_revision_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE SEQUENCE "public"."memory_graph_dirty_revision_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "account_integration_entities" (
	"id" text PRIMARY KEY,
	"account_integration_id" text NOT NULL,
	"kind" text NOT NULL,
	"external_id" text NOT NULL,
	"name" text,
	"is_person" boolean,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_integration_entities_kind_check" CHECK ("kind" IN ('channel', 'user')),
	CONSTRAINT "account_integration_entities_external_id_check" CHECK (length("external_id") > 0),
	CONSTRAINT "account_integration_entities_name_check" CHECK ("name" IS NULL OR length("name") > 0),
	CONSTRAINT "account_integration_entities_is_person_check" CHECK ("kind" = 'user' OR "is_person" IS NULL)
);
--> statement-breakpoint
CREATE TABLE "account_integration_projects" (
	"account_integration_id" text,
	"project_id" text,
	"account_id" text NOT NULL,
	CONSTRAINT "account_integration_projects_pkey" PRIMARY KEY("account_integration_id","project_id")
);
--> statement-breakpoint
CREATE TABLE "account_integrations" (
	"id" text PRIMARY KEY,
	"roster_retry_attempts" integer DEFAULT 0 NOT NULL,
	"roster_retry_first_failed_at" timestamp with time zone,
	"roster_retry_not_before" timestamp with time zone,
	"roster_retry_gave_up_at" timestamp with time zone,
	"roster_retry_last_error" text,
	"teardown_retry_attempts" integer DEFAULT 0 NOT NULL,
	"teardown_retry_first_failed_at" timestamp with time zone,
	"teardown_retry_not_before" timestamp with time zone,
	"teardown_retry_gave_up_at" timestamp with time zone,
	"teardown_retry_last_error" text,
	"account_id" text NOT NULL,
	"provider" "integration_provider" NOT NULL,
	"external_id" text,
	"config" jsonb,
	"coverage" jsonb,
	"access_mode" "integration_access_mode" DEFAULT 'all_projects'::"integration_access_mode" NOT NULL,
	"display_name" text NOT NULL,
	"disabled_at" timestamp with time zone,
	"disabled_reason" "account_integration_disabled_reason",
	"lifecycle_revision" integer DEFAULT 0 NOT NULL,
	"access_revision" integer DEFAULT 0 NOT NULL,
	"teardown_pending_at" timestamp with time zone,
	"teardown_next_attempt_at" timestamp with time zone,
	"teardown_last_attempt_at" timestamp with time zone,
	"health_checked_at" timestamp with time zone,
	"health_error" text,
	"created_by" text,
	"mcp_transport" text,
	"mcp_stdio_command" text,
	"mcp_stdio_package" text,
	"mcp_stdio_args" jsonb,
	"alias" text,
	"url" text,
	"auth_type" text,
	"oauth_client_id" text,
	"oauth_scopes" text,
	"oauth_client_source" text,
	"oauth_client_redirect_uri" text,
	"oauth_client_scope" text,
	"roster_scan_due_at" timestamp with time zone,
	"roster_claim_token" text,
	"roster_claim_until" timestamp with time zone,
	"teardown_claim_token" text,
	"teardown_claim_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_integrations_account_id_uidx" UNIQUE("account_id","id"),
	CONSTRAINT "account_integrations_account_provider_id_uidx" UNIQUE("account_id","provider","id"),
	CONSTRAINT "account_integrations_provider_shape_v2_check" CHECK (("provider" = 'slack'
          AND "mcp_transport" IS NULL AND "mcp_stdio_command" IS NULL
          AND "mcp_stdio_package" IS NULL AND "mcp_stdio_args" IS NULL
          AND "config" IS NULL AND "external_id" IS NULL AND "coverage" IS NULL
          AND "alias" IS NULL
          AND "url" IS NULL
          AND "auth_type" IS NULL
          AND "oauth_client_id" IS NULL
          AND "oauth_scopes" IS NULL
          AND "oauth_client_source" IS NULL
          AND "oauth_client_redirect_uri" IS NULL
          AND "oauth_client_scope" IS NULL)
        OR ("provider" = 'mcp'
          AND "config" IS NULL AND "external_id" IS NULL AND "coverage" IS NULL
          AND "alias" IS NOT NULL
          AND "mcp_transport" IS NOT NULL AND "mcp_transport" IN ('http', 'stdio')
          AND "auth_type" IS NOT NULL
          AND (("mcp_transport" = 'http'
            AND "url" IS NOT NULL AND "auth_type" IN ('none', 'bearer', 'oauth')
            AND "mcp_stdio_command" IS NULL AND "mcp_stdio_package" IS NULL
            AND "mcp_stdio_args" IS NULL)
          OR ("mcp_transport" = 'stdio'
            AND "url" IS NULL AND "auth_type" = 'none'
            AND "oauth_client_id" IS NULL AND "oauth_scopes" IS NULL
            AND "oauth_client_source" IS NULL AND "oauth_client_redirect_uri" IS NULL
            AND "oauth_client_scope" IS NULL
            AND "mcp_stdio_command" IS NOT NULL AND "mcp_stdio_command" IN ('npx', 'uvx')
            AND "mcp_stdio_package" IS NOT NULL
            AND "mcp_stdio_args" IS NOT NULL AND jsonb_typeof("mcp_stdio_args") = 'array')))
        OR ("provider"::text = 'gitlab_instance'
          AND "mcp_transport" IS NULL AND "mcp_stdio_command" IS NULL
          AND "mcp_stdio_package" IS NULL AND "mcp_stdio_args" IS NULL
          AND "external_id" IS NOT NULL AND "external_id" !~ '^[0-9]+$'
          AND "coverage" IS NULL AND "config" IS NOT NULL
          AND jsonb_typeof("config") = 'object'
          AND "config" ?& ARRAY['applicationId', 'clientSecretCiphertext']
          AND jsonb_typeof("config"->'applicationId') = 'string'
          AND length("config"->>'applicationId') > 0
          AND "config"->>'clientSecretCiphertext' IS NOT NULL
          AND "config"->>'clientSecretCiphertext' LIKE 'as1.%'
          AND NOT ("config" ? 'clientSecret')
          AND "alias" IS NULL AND "url" IS NULL AND "auth_type" IS NULL
          AND "oauth_client_id" IS NULL AND "oauth_scopes" IS NULL
          AND "oauth_client_source" IS NULL AND "oauth_client_redirect_uri" IS NULL
          AND "oauth_client_scope" IS NULL)
        OR ("provider"::text = 'github_app'
          AND "mcp_transport" IS NULL AND "mcp_stdio_command" IS NULL
          AND "mcp_stdio_package" IS NULL AND "mcp_stdio_args" IS NULL
          AND "external_id" IS NOT NULL AND "external_id" ~ '^[1-9][0-9]{0,19}$'
          AND "config" IS NOT NULL AND jsonb_typeof("config") = 'object'
          AND "config" ?& ARRAY['targetLogin', 'targetType', 'repositorySelection', 'boundByUserId']
          AND jsonb_typeof("config"->'targetLogin') = 'string'
          AND "config"->>'targetType' IN ('User', 'Organization')
          AND "config"->>'repositorySelection' IN ('all', 'selected')
          AND "coverage" IS NOT NULL AND jsonb_typeof("coverage") = 'array'
          AND "alias" IS NULL AND "url" IS NULL AND "auth_type" IS NULL
          AND "oauth_client_id" IS NULL AND "oauth_scopes" IS NULL
          AND "oauth_client_source" IS NULL AND "oauth_client_redirect_uri" IS NULL
          AND "oauth_client_scope" IS NULL)
        OR ("provider"::text = 'gitlab_bot'
          AND "mcp_transport" IS NULL AND "mcp_stdio_command" IS NULL
          AND "mcp_stdio_package" IS NULL AND "mcp_stdio_args" IS NULL
          AND "external_id" IS NOT NULL AND "external_id" ~ '^[][a-z0-9.:-]+#[1-9][0-9]{0,19}$'
          AND "config" IS NOT NULL AND jsonb_typeof("config") = 'object'
          AND "config" ?& ARRAY['host', 'botUserId', 'botLogin', 'tokenKind', 'refreshSeq', 'namespaces']
          AND "external_id" = ("config"->>'host') || '#' || ("config"->>'botUserId')
          AND "config"->>'tokenKind' IN ('project_access_token', 'group_access_token', 'service_account')
          AND jsonb_typeof("config"->'namespaces') = 'array'
          AND "coverage" IS NOT NULL AND jsonb_typeof("coverage") = 'array'
          AND "alias" IS NULL AND "url" IS NULL AND "auth_type" IS NULL
          AND "oauth_client_id" IS NULL AND "oauth_scopes" IS NULL
          AND "oauth_client_source" IS NULL AND "oauth_client_redirect_uri" IS NULL
          AND "oauth_client_scope" IS NULL)),
	CONSTRAINT "account_integrations_disabled_shape_check" CHECK (("disabled_at" IS NULL) = ("disabled_reason" IS NULL)),
	CONSTRAINT "account_integrations_lifecycle_revision_check" CHECK ("lifecycle_revision" >= 0),
	CONSTRAINT "account_integrations_access_revision_check" CHECK ("access_revision" >= 0)
);
--> statement-breakpoint
CREATE TABLE "account_keys" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"public_key" text NOT NULL,
	"private_key_wrapped" text,
	"authority_signature" text,
	"status" text NOT NULL,
	"retire_requested_at" timestamp with time zone,
	"retired_at" timestamp with time zone,
	"reseal_last_error" text,
	"reseal_retry_attempts" integer DEFAULT 0 NOT NULL,
	"reseal_retry_not_before" timestamp with time zone,
	"reseal_due_at" timestamp with time zone,
	"reseal_claim_token" text,
	"reseal_claim_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_keys_custody_check" CHECK (("private_key_wrapped" IS NOT NULL) <> ("authority_signature" IS NOT NULL)),
	CONSTRAINT "account_keys_status_check" CHECK ("status" IN ('active', 'retiring', 'retired'))
);
--> statement-breakpoint
CREATE TABLE "accounts" (
	"id" text PRIMARY KEY,
	"slug" text NOT NULL UNIQUE,
	"kbs_url" text,
	"kbs_authority_type" text,
	"kbs_trust_anchor" jsonb,
	"logo" text,
	"metadata" text,
	"deletion_started_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "accounts_kbs_config_check" CHECK (("kbs_url" IS NULL AND "kbs_authority_type" IS NULL AND "kbs_trust_anchor" IS NULL) OR ("kbs_url" IS NOT NULL AND "kbs_authority_type" = 'trustee' AND "kbs_authority_type" IS NOT NULL AND "kbs_trust_anchor" IS NOT NULL))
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
	"process_unconfirmed_at" timestamp with time zone,
	"process_unconfirmed_incarnation_id" text,
	"stranded_repair_retry_attempts" integer DEFAULT 0 NOT NULL,
	"stranded_repair_retry_first_failed_at" timestamp with time zone,
	"stranded_repair_retry_not_before" timestamp with time zone,
	"stranded_repair_retry_gave_up_at" timestamp with time zone,
	"stranded_repair_retry_last_error" text,
	"task_id" text NOT NULL,
	"runtime_id" text,
	"role_id" text NOT NULL,
	"execution_repo" jsonb,
	"execution_project_id" text,
	"execution_generation" integer DEFAULT 0 NOT NULL,
	"validator_recycle_token" text,
	"validator_recycle_stop_confirmed_at" timestamp with time zone,
	"recycle_completed_todo_anchor" integer DEFAULT 0,
	"goal_acceptance_freeze_token" text,
	"goal_acceptance_freeze_stop_confirmed_at" timestamp with time zone,
	"state" text NOT NULL,
	"last_lifecycle_event_id" text,
	"projection_updated_at" timestamp with time zone,
	"agent_config" jsonb NOT NULL,
	"worktree_path" text NOT NULL,
	"branch_name" text NOT NULL,
	"wire_name" text NOT NULL,
	"instance_index" integer DEFAULT 1 NOT NULL,
	"pid" integer,
	"session_id" text,
	"session_provisional" boolean DEFAULT false NOT NULL,
	"turn_incarnation_id" text,
	"runtime_spawn_accepted_incarnation_id" text,
	"runtime_spawn_accepted_connection_seq" bigint,
	"runtime_spawn_terminal_incarnation_id" text,
	"turn_epoch" bigint DEFAULT 0 NOT NULL,
	"runtime_observed_state" text,
	"runtime_idle_since" timestamp with time zone,
	"idle_rest_input_grace_until" timestamp with time zone,
	"runtime_stream_epoch" text,
	"runtime_stream_sequence" bigint,
	"runtime_observed_at" timestamp with time zone,
	"runtime_observed_spawn_incarnation_id" text,
	"runtime_observed_turn_epoch" bigint,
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
	"auto_start_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source" text DEFAULT 'runtime' NOT NULL,
	"system_input_count" integer DEFAULT 0 NOT NULL,
	"error_type" text,
	"error_coordinator_notified_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_reason" text,
	"last_error_kind" text,
	"last_error_provider_code" text,
	"last_error_message" text,
	"last_error_at" timestamp with time zone,
	"token_usage" jsonb,
	"stopped_at" timestamp with time zone,
	"last_spawn_at" timestamp with time zone,
	"session_started_at" timestamp with time zone,
	"workspace_cleaned_at" timestamp with time zone,
	"workspace_clean_claim_id" text,
	"workspace_clean_claimed_at" timestamp with time zone,
	"dev_server_id" text,
	"dev_server_url" text,
	"memory_save_reflected_at" timestamp with time zone,
	"playwright_sessions" jsonb,
	"running_ms" bigint DEFAULT 0 NOT NULL,
	"running_since" timestamp with time zone,
	"branch_status" jsonb,
	"resume_nudge_pending" boolean DEFAULT false NOT NULL,
	"commit_claim_nudge_sha" text,
	"idle_todos_nudge_key" text,
	"stranded_repair_at" timestamp with time zone DEFAULT now(),
	"stranded_repair_claim_token" text,
	"stranded_repair_claim_until" timestamp with time zone,
	CONSTRAINT "agents_task_id_uidx" UNIQUE("task_id","id"),
	CONSTRAINT "agents_running_ms_nonnegative" CHECK ("running_ms" >= 0),
	CONSTRAINT "agents_turn_epoch_check" CHECK ("turn_epoch" >= 0),
	CONSTRAINT "agents_prompt_snapshot_pair_check" CHECK (("prompt_snapshot" IS NULL) = ("prompt_snapshot_fingerprint" IS NULL)),
	CONSTRAINT "agents_session_provisional_requires_session_check" CHECK (NOT "session_provisional" OR "session_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "analytics_archived_agents" (
	"agent_id" integer PRIMARY KEY,
	"task_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"token_usage" jsonb,
	"running_ms" bigint DEFAULT 0 NOT NULL,
	"last_spawn_at" timestamp with time zone,
	"adapter_type" text,
	"role_is_validator" boolean,
	"role_is_coordinator" boolean,
	CONSTRAINT "analytics_archived_agents_running_ms_nonnegative" CHECK ("running_ms" >= 0)
);
--> statement-breakpoint
CREATE TABLE "analytics_archived_documents" (
	"document_id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"archived_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_archived_dreams" (
	"event_id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_archived_tasks" (
	"task_id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"created_by" text,
	"first_activity_at" timestamp with time zone,
	"created_at" timestamp with time zone,
	"kind" text,
	"source" "task_source",
	"validated" boolean DEFAULT false NOT NULL,
	"archived_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "artifacts" (
	"id" text PRIMARY KEY,
	"ci_retry_attempts" integer DEFAULT 0 NOT NULL,
	"ci_retry_first_failed_at" timestamp with time zone,
	"ci_retry_not_before" timestamp with time zone,
	"ci_retry_gave_up_at" timestamp with time zone,
	"ci_retry_last_error" text,
	"mergeability_retry_attempts" integer DEFAULT 0 NOT NULL,
	"mergeability_retry_first_failed_at" timestamp with time zone,
	"mergeability_retry_not_before" timestamp with time zone,
	"mergeability_retry_gave_up_at" timestamp with time zone,
	"mergeability_retry_last_error" text,
	"mergeability_retry_head_sha" text,
	"task_id" text NOT NULL,
	"project_id" text,
	"agent_id" integer,
	"type" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"seq" integer,
	"ref_data" jsonb NOT NULL,
	"blob_id" uuid,
	"pr_number" integer,
	"pr_url" text,
	"ci_next_check_at" timestamp with time zone,
	"ci_reconcile_head" text,
	"ci_claim_token" text,
	"ci_claim_until" timestamp with time zone,
	"mergeability_next_check_at" timestamp with time zone,
	"mergeability_claim_token" text,
	"mergeability_claim_until" timestamp with time zone,
	"mergeability_check_attempts" integer DEFAULT 0 NOT NULL,
	"present_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "artifacts_task_id_id_uidx" UNIQUE("task_id","id")
);
--> statement-breakpoint
CREATE TABLE "canvas_import_requests" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"host_task_id" text NOT NULL,
	"account_integration_id" text NOT NULL,
	"project_integration_id" text NOT NULL,
	"external_workspace_id" text NOT NULL,
	"canvas_id" text NOT NULL,
	"team_proven" boolean DEFAULT true NOT NULL,
	"requested_by_user_id" text NOT NULL,
	"requester_external_user_id" text NOT NULL,
	"source_authority" jsonb,
	"source_ref_id" text,
	"channel_id" text NOT NULL,
	"message_ts" text NOT NULL,
	"thread_ts" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"outcome" text,
	"failure_code" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"provider_dispatch_started_at" timestamp with time zone,
	"provider_dispatch_lease_until" timestamp with time zone,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"document_id" text,
	"binding_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "canvas_import_requests_state_check" CHECK ("state" IN ('pending', 'done', 'failed')),
	CONSTRAINT "canvas_import_requests_outcome_check" CHECK ("outcome" IS NULL OR "outcome" IN ('imported', 'attached')),
	CONSTRAINT "canvas_import_requests_attempts_check" CHECK ("attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "canvas_sync_requests" (
	"id" bigserial PRIMARY KEY,
	"document_id" text NOT NULL,
	"project_id" text NOT NULL,
	"host_task_id" text,
	"reason" text,
	"publication_request_id" uuid,
	"publication_revision_id" text,
	"access" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "canvas_sync_requests_reason_check" CHECK ("reason" IS NULL OR "reason" IN ('mention', 'publish'))
);
--> statement-breakpoint
CREATE TABLE "code_ownership_records" (
	"account_id" text NOT NULL,
	"host" text NOT NULL,
	"forge_repo_id" text NOT NULL,
	"commit_sha" text NOT NULL,
	"kind" text NOT NULL,
	"ref_name" text,
	"task_id" text NOT NULL,
	"evidence_ref" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "code_ownership_records_identity_uidx" UNIQUE NULLS NOT DISTINCT("host","forge_repo_id","commit_sha","kind","task_id","ref_name"),
	CONSTRAINT "code_ownership_records_kind_check" CHECK ("kind" IN ('merge', 'tag')),
	CONSTRAINT "code_ownership_records_ref_check" CHECK (("kind" = 'merge' AND "ref_name" IS NULL) OR ("kind" = 'tag' AND "ref_name" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "credential_accounts" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"forge_login" text,
	"forge_created_at" timestamp with time zone,
	"oauth_client_id" text,
	"cloud_org_id" text,
	"cloud_org_slug" text,
	"cloud_scopes" text[],
	"cloud_client_id" text,
	"cloud_sub" text,
	"cloud_grant_id" text,
	"cloud_grant_gen" bigint,
	"cloud_grant_acked" boolean,
	"cloud_reauth_required_at" timestamp with time zone,
	"gitlab_instance_id" text GENERATED ALWAYS AS (CASE WHEN provider_id LIKE 'gitlab:%' THEN substring(provider_id from 8) ELSE NULL END) STORED,
	"user_id" text NOT NULL,
	"access_token_ciphertext" text,
	"refresh_token_ciphertext" text,
	"id_token_ciphertext" text,
	"access_token_expires_at" timestamp with time zone,
	"refresh_token_expires_at" timestamp with time zone,
	"scope" text,
	"password" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credential_accounts_unc_cloud_org" CHECK (("provider_id" = 'unc_cloud') = ("cloud_org_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "diff_snapshots" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"agent_id" integer NOT NULL,
	"scope" text NOT NULL,
	"commit_sha" text,
	"base" text,
	"head" text,
	"base_ref" text,
	"uncommitted_included" boolean NOT NULL,
	"spawn_incarnation_id" text NOT NULL,
	"seq" bigint NOT NULL,
	"blob_id" uuid NOT NULL,
	"content_hash" text NOT NULL,
	"manifest" jsonb NOT NULL,
	"captured_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"superseded_at" timestamp with time zone,
	CONSTRAINT "diff_snapshots_scope_check" CHECK ("scope" IN ('task','uncommitted','commit')),
	CONSTRAINT "diff_snapshots_commit_check" CHECK (("scope" = 'commit') = ("commit_sha" IS NOT NULL)),
	CONSTRAINT "diff_snapshots_seq_check" CHECK ("seq" >= 0)
);
--> statement-breakpoint
CREATE TABLE "document_binding_work" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"binding_id" text NOT NULL,
	"work_kind" text NOT NULL,
	"dirty_since" timestamp with time zone,
	"written_at" timestamp with time zone,
	"target_version" integer,
	"abandon" boolean DEFAULT false NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"first_failed_at" timestamp with time zone,
	"failure_count" integer DEFAULT 0 NOT NULL,
	"provider_dispatch_started_at" timestamp with time zone,
	"provider_dispatch_lease_until" timestamp with time zone,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"last_error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_binding_work_binding_kind_uidx" UNIQUE("binding_id","work_kind"),
	CONSTRAINT "document_binding_work_kind_check" CHECK ("work_kind" IN ('provision', 'push', 'reconcile', 'cleanup', 'recover')),
	CONSTRAINT "document_binding_work_lease_check" CHECK (("lease_token" IS NULL) = ("lease_expires_at" IS NULL)),
	CONSTRAINT "document_binding_work_failure_count_check" CHECK ("failure_count" >= 0),
	CONSTRAINT "document_binding_work_target_version_check" CHECK ("target_version" IS NULL OR "target_version" >= 0)
);
--> statement-breakpoint
CREATE TABLE "document_bindings" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"document_id" text,
	"account_integration_id" text,
	"provider_scope_id" text,
	"integration_entity_id" text,
	"project_integration_id" text,
	"state" text DEFAULT 'live' NOT NULL,
	"origin" text DEFAULT 'owned' NOT NULL,
	"desired_document_revision_id" text,
	"applied_document_revision_id" text,
	"failure_code" text,
	"current_observation_id" text,
	"creation_provenance" text NOT NULL,
	"project_binding_revision" integer DEFAULT 0 NOT NULL,
	"document_binding_revision" integer DEFAULT 0 NOT NULL,
	"lifecycle_revision" integer DEFAULT 0 NOT NULL,
	"next_pull_at" timestamp with time zone,
	"provider_dispatch_started_at" timestamp with time zone,
	"provider_dispatch_lease_until" timestamp with time zone,
	"pull_lease_token" text,
	"pull_lease_expires_at" timestamp with time zone,
	"last_pull_at" timestamp with time zone,
	"pull_failure_count" integer DEFAULT 0 NOT NULL,
	"binding_revision" integer DEFAULT 0 NOT NULL,
	"created_by_user_id" text,
	"removed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_bindings_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "document_bindings_project_id_document_uidx" UNIQUE("project_id","id","document_id"),
	CONSTRAINT "document_bindings_state_check" CHECK ("state" IN ('provisioning', 'live', 'unavailable', 'quarantined', 'retiring', 'cleanup_unavailable', 'removed')),
	CONSTRAINT "document_bindings_origin_check" CHECK ("origin" IN ('owned', 'imported')),
	CONSTRAINT "document_bindings_scope_check" CHECK (("provider_scope_id" IS NOT NULL AND "account_integration_id" IS NOT NULL)
        OR ("state" = 'cleanup_unavailable' AND "provider_scope_id" IS NULL AND "account_integration_id" IS NULL AND "integration_entity_id" IS NULL AND "project_integration_id" IS NULL)),
	CONSTRAINT "document_bindings_entity_check" CHECK ("integration_entity_id" IS NOT NULL OR "provider_scope_id" IS NULL OR "state" IN ('provisioning', 'removed')),
	CONSTRAINT "document_bindings_detached_revisions_check" CHECK ("document_id" IS NOT NULL OR ("desired_document_revision_id" IS NULL AND "applied_document_revision_id" IS NULL)),
	CONSTRAINT "document_bindings_removed_check" CHECK (("state" = 'removed') = ("removed_at" IS NOT NULL)),
	CONSTRAINT "document_bindings_lifecycle_revision_check" CHECK ("lifecycle_revision" >= 0),
	CONSTRAINT "document_bindings_binding_revision_check" CHECK ("binding_revision" >= 0),
	CONSTRAINT "document_bindings_project_binding_revision_check" CHECK ("project_binding_revision" >= 0),
	CONSTRAINT "document_bindings_document_binding_revision_check" CHECK ("document_binding_revision" >= 0),
	CONSTRAINT "document_bindings_pull_lease_check" CHECK (("pull_lease_token" IS NULL) = ("pull_lease_expires_at" IS NULL)),
	CONSTRAINT "document_bindings_pull_failures_check" CHECK ("pull_failure_count" >= 0)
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
	CONSTRAINT "document_changelog_action_check" CHECK ("action" IN ('create', 'update', 'patch', 'promote', 'delete'))
);
--> statement-breakpoint
CREATE TABLE "document_kinds" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_kinds_project_name_uidx" UNIQUE("project_id","name")
);
--> statement-breakpoint
CREATE TABLE "document_observations" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"number" integer NOT NULL,
	"binding_id" text NOT NULL,
	"document_id" text NOT NULL,
	"document_revision_id" text NOT NULL,
	"provider_revision_token" text,
	"provider_content_hash" text,
	"provider_metadata" jsonb,
	"cause" text NOT NULL,
	"provider_actor_external_id" text,
	"mapped_user_id" text,
	"observed_at" timestamp with time zone NOT NULL,
	"verified_current_at" timestamp with time zone,
	"availability" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_observations_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "document_observations_document_id_uidx" UNIQUE("document_id","id"),
	CONSTRAINT "document_observations_project_number_uidx" UNIQUE("project_id","number"),
	CONSTRAINT "document_observations_binding_id_uidx" UNIQUE("project_id","binding_id","document_id","id"),
	CONSTRAINT "document_observations_number_check" CHECK ("number" >= 1),
	CONSTRAINT "document_observations_availability_check" CHECK ("availability" IN ('available', 'unavailable', 'removed'))
);
--> statement-breakpoint
CREATE TABLE "document_proposals" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"document_project_id" text NOT NULL,
	"document_id" text NOT NULL,
	"number" integer NOT NULL,
	"task_project_id" text NOT NULL,
	"task_id" text,
	"task_cycle" integer NOT NULL,
	"base_revision_id" text,
	"base_proposal_id" text,
	"parent_proposal_id" text,
	"root_proposal_id" text NOT NULL,
	"title" text NOT NULL,
	"kind" text,
	"canonical_markdown" text NOT NULL,
	"content_hash" text NOT NULL,
	"rationale" text NOT NULL,
	"created_by_agent_id" integer,
	"created_by_agent_wire_name" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"applied_revision_id" text,
	"decided_by_user_id" text,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_proposals_document_number_uidx" UNIQUE("document_id","number"),
	CONSTRAINT "document_proposals_document_id_uidx" UNIQUE("document_id","id"),
	CONSTRAINT "document_proposals_task_project_id_uidx" UNIQUE("task_project_id","id"),
	CONSTRAINT "document_proposals_number_check" CHECK ("number" > 0),
	CONSTRAINT "document_proposals_task_cycle_check" CHECK ("task_cycle" > 0),
	CONSTRAINT "document_proposals_state_check" CHECK ("state" IN ('pending', 'staged', 'applied', 'rejected', 'cancelled', 'invalidated', 'conflicted')),
	CONSTRAINT "document_proposals_decision_check" CHECK (("state" = 'pending' AND "applied_revision_id" IS NULL AND "decided_by_user_id" IS NULL AND "decided_at" IS NULL)
        OR ("state" = 'staged' AND "applied_revision_id" IS NULL AND "decided_by_user_id" IS NULL AND "decided_at" IS NOT NULL)
        OR ("state" = 'applied' AND "applied_revision_id" IS NOT NULL AND "decided_at" IS NOT NULL)
        OR ("state" IN ('rejected', 'cancelled', 'invalidated', 'conflicted') AND "applied_revision_id" IS NULL AND "decided_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "document_revisions" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"document_id" text NOT NULL,
	"version" integer NOT NULL,
	"canonical_markdown" text NOT NULL,
	"content_hash" text NOT NULL,
	"title" text NOT NULL,
	"kind" text,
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
CREATE TABLE "document_sync_drains" (
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"document_id" text PRIMARY KEY,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"retry_last_error" text,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	CONSTRAINT "document_sync_drains_claim_pair_check" CHECK (("claim_token" IS NULL) = ("claim_until" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "documents" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text,
	"manager_task_id" text,
	"placement" text DEFAULT 'task' NOT NULL,
	"source_task_id" text,
	"source_task_number" integer,
	"source_task_title" text,
	"state" text DEFAULT 'live' NOT NULL,
	"current_revision_id" text,
	"retention_state" text DEFAULT 'ordinary' NOT NULL,
	"released_at" timestamp with time zone,
	"released_by_user_id" text,
	"release_rationale" text,
	"seq" integer NOT NULL,
	"kind" text,
	"title" text,
	"body" text,
	"version" integer,
	"created_by_agent_id" integer,
	"updated_by_agent_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"search_vec" tsvector GENERATED ALWAYS AS (unc_tsvector_join(setweight(unc_search_vec(coalesce(title, '')), 'A'), setweight(unc_search_vec(coalesce(body, '')), 'B'))) STORED,
	CONSTRAINT "documents_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "documents_placement_check" CHECK ("placement" IN ('task', 'library')),
	CONSTRAINT "documents_state_check" CHECK ("state" IN ('reserved', 'live')),
	CONSTRAINT "documents_projection_state_check" CHECK (("state" = 'reserved' AND "current_revision_id" IS NULL AND "kind" IS NULL AND "title" IS NULL AND "body" IS NULL AND "version" IS NULL)
        OR ("state" = 'live' AND "current_revision_id" IS NOT NULL AND "kind" IS NOT NULL AND "title" IS NOT NULL AND "body" IS NOT NULL AND "version" > 0)),
	CONSTRAINT "documents_retention_state_check" CHECK ("retention_state" IN ('ordinary', 'pinned', 'released')),
	CONSTRAINT "documents_release_state_check" CHECK (("retention_state" = 'released') = ("released_at" IS NOT NULL) AND ("released_at" IS NOT NULL OR ("released_by_user_id" IS NULL AND "release_rationale" IS NULL))),
	CONSTRAINT "documents_source_snapshot_pair_check" CHECK (("source_task_number" IS NULL) = ("source_task_title" IS NULL)),
	CONSTRAINT "documents_task_placement_source_check" CHECK ("placement" <> 'task' OR ("source_task_number" IS NOT NULL AND "source_task_title" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "email_outbox" (
	"id" text PRIMARY KEY,
	"tag" text NOT NULL,
	"to_address" text NOT NULL,
	"subject" text NOT NULL,
	"html" text,
	"text_body" text,
	"idempotency_key" text NOT NULL UNIQUE,
	"status" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp with time zone,
	"settled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"retry_last_error" text,
	CONSTRAINT "email_outbox_status_check" CHECK ("status" IN ('pending', 'sent', 'failed', 'expired')),
	CONSTRAINT "email_outbox_settled_check" CHECK (("status" = 'pending') = ("settled_at" IS NULL)),
	CONSTRAINT "email_outbox_retry_check" CHECK ("retry_attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" text PRIMARY KEY,
	"followup_retry_attempts" integer DEFAULT 0 NOT NULL,
	"followup_retry_first_failed_at" timestamp with time zone,
	"followup_retry_not_before" timestamp with time zone,
	"followup_retry_gave_up_at" timestamp with time zone,
	"followup_retry_last_error" text,
	"task_id" text NOT NULL,
	"agent_id" integer,
	"channel_id" uuid,
	"event_type" text NOT NULL,
	"source" text NOT NULL,
	"payload" jsonb NOT NULL,
	"dedupe_key" text,
	"followup_input_enqueued_at" timestamp with time zone,
	"lifecycle_subject_kind" text,
	"lifecycle_task_id" text,
	"lifecycle_agent_id" integer,
	"previous_lifecycle_event_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"followup_repair_at" timestamp with time zone,
	"followup_repair_claim_token" text,
	"followup_repair_claim_until" timestamp with time zone,
	CONSTRAINT "events_task_id_id_uidx" UNIQUE("task_id","id"),
	CONSTRAINT "events_lifecycle_task_event_uidx" UNIQUE("lifecycle_task_id","id"),
	CONSTRAINT "events_lifecycle_agent_event_uidx" UNIQUE("lifecycle_task_id","lifecycle_agent_id","id"),
	CONSTRAINT "events_lifecycle_kind_task_event_uidx" UNIQUE("lifecycle_subject_kind","lifecycle_task_id","id"),
	CONSTRAINT "events_lifecycle_agent_id_event_uidx" UNIQUE("lifecycle_agent_id","id"),
	CONSTRAINT "events_id_ulid_check" CHECK ("id" ~ '^[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
	CONSTRAINT "events_lifecycle_subject_shape_check" CHECK ((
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
      ))
);
--> statement-breakpoint
CREATE TABLE "external_failure_blocked_work" (
	"cause_id" text,
	"work_kind" text,
	"work_id" text,
	"task_id" text,
	"project_id" text,
	"unblock_pending_at" timestamp with time zone,
	"unblock_episode" integer,
	"blocked_at" timestamp with time zone NOT NULL,
	CONSTRAINT "external_failure_blocked_work_pkey" PRIMARY KEY("cause_id","work_kind","work_id")
);
--> statement-breakpoint
CREATE TABLE "external_failure_causes" (
	"id" text PRIMARY KEY,
	"account_id" text,
	"system" text NOT NULL,
	"scope_key" text NOT NULL,
	"work_kind" text NOT NULL,
	"credential_key" text NOT NULL,
	"project_id" text,
	"integration_id" text,
	"disposition" text,
	"error_class" text,
	"http_status" integer,
	"message" text,
	"hint" text,
	"first_failed_at" timestamp with time zone,
	"last_failed_at" timestamp with time zone,
	"failure_count" integer DEFAULT 0 NOT NULL,
	"failure_revision" bigint DEFAULT 0 NOT NULL,
	"blocked_at" timestamp with time zone,
	"reset_at" timestamp with time zone,
	"episode" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_failure_causes_account_check" CHECK (("system" IN ('storage','email','web_push') AND "account_id" IS NULL) OR ("system" <> 'storage' AND "account_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "external_failure_credential_epochs" (
	"account_id" text,
	"credential_key" text,
	"epoch" bigint DEFAULT 0 NOT NULL,
	"rotated_at" timestamp with time zone,
	CONSTRAINT "external_failure_credential_epochs_pkey" PRIMARY KEY("account_id","credential_key")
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
	"account_integration_id" text NOT NULL,
	"origin_project_id" text,
	"origin_integration_id" text,
	"provider" text NOT NULL,
	"external_workspace_id" text NOT NULL,
	"external_user_id" text NOT NULL,
	"admin_issued" boolean DEFAULT false NOT NULL,
	"delivery_pending_at" timestamp with time zone,
	"token_hash" text NOT NULL,
	"token_ciphertext" text,
	"email" text,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"consumed_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "file_blobs" (
	"id" uuid PRIMARY KEY,
	"backend" text NOT NULL,
	"kind" text NOT NULL,
	"object_key" text NOT NULL,
	"dedupe_key" text,
	"size_bytes" bigint,
	"sha256" text,
	"state" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp with time zone,
	"reference_checked_at" timestamp with time zone,
	"delete_first_failed_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"last_error" text,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "file_blobs_backend_check" CHECK ("backend" IN ('local','s3')),
	CONSTRAINT "file_blobs_kind_check" CHECK ("kind" IN ('upload','artifact','session-export','slack-staging','image','diff-snapshot')),
	CONSTRAINT "file_blobs_state_check" CHECK ("state" IN ('pending','live','deleting','delete_failed')),
	CONSTRAINT "file_blobs_size_check" CHECK ("size_bytes" IS NULL OR "size_bytes" >= 0),
	CONSTRAINT "file_blobs_pending_expiry_check" CHECK ("state" <> 'pending' OR "expires_at" IS NOT NULL),
	CONSTRAINT "file_blobs_deleting_due_check" CHECK ("state" <> 'deleting' OR "next_attempt_at" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "finding_decisions" (
	"id" text PRIMARY KEY,
	"finding_id" text NOT NULL,
	"project_id" text NOT NULL,
	"seq" integer NOT NULL,
	"decision" text NOT NULL,
	"actor_kind" text NOT NULL,
	"actor_user_id" text,
	"actor_agent_id" integer,
	"comment" text,
	"authorized_change" text,
	"command_scope_task_id" text,
	"command_id" text,
	"command_request_hash" char(64),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "finding_decisions_finding_seq_uidx" UNIQUE("finding_id","seq"),
	CONSTRAINT "finding_decisions_seq_check" CHECK ("seq" >= 1),
	CONSTRAINT "finding_decisions_decision_check" CHECK ("decision" IN ('fix', 'fixed', 'wont_fix', 'reject', 'answer', 'comment', 'needs_decision')),
	CONSTRAINT "finding_decisions_actor_kind_check" CHECK ("actor_kind" IN ('user', 'goalie', 'collab_parent', 'coordinator', 'validator', 'system')),
	CONSTRAINT "finding_decisions_command_shape_check" CHECK (num_nonnulls("command_scope_task_id", "command_id", "command_request_hash") IN (0, 3))
);
--> statement-breakpoint
CREATE TABLE "forge_channel_comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"channel_id" uuid NOT NULL,
	"role" text NOT NULL,
	"outbox_op_id" uuid,
	"marker" text NOT NULL,
	"author_id" text NOT NULL,
	"comment_id" text,
	"url" text,
	"reconcile_after" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "forge_ci_head_states" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"provider" text NOT NULL,
	"host" text NOT NULL,
	"forge_repo_id" text NOT NULL,
	"head_sha" text NOT NULL,
	"authority" jsonb NOT NULL,
	"candidate_authorities" jsonb DEFAULT '[]' NOT NULL,
	"project_ids" text[] NOT NULL,
	"pr_witnesses" jsonb DEFAULT '[]' NOT NULL,
	"observed_branches" jsonb DEFAULT '[]' NOT NULL,
	"pending_attempts" jsonb DEFAULT '[]' NOT NULL,
	"demand_revision" integer DEFAULT 1 NOT NULL,
	"observation_revision" integer DEFAULT 0 NOT NULL,
	"terminal_demand" boolean DEFAULT false NOT NULL,
	"settled_demand" boolean DEFAULT false NOT NULL,
	"inventory_status" text,
	"covered_demand_revision" integer,
	"generation" integer DEFAULT 0 NOT NULL,
	"last_outcome" text,
	"last_fingerprint" text,
	"outcome_delivery_id" uuid,
	"eligible_checked_at" timestamp with time zone,
	"pending_fingerprint" text,
	"pending_since" timestamp with time zone,
	"runtime_unplaceable_since" timestamp with time zone,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_not_before" timestamp with time zone,
	"retry_last_error" text,
	"retry_first_failed_at" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "forge_identity_prompts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"host" text NOT NULL,
	"repo_id" text NOT NULL,
	"target_kind" text NOT NULL,
	"number" bigint NOT NULL,
	"provider_user_id" text NOT NULL,
	"outbox_op_id" uuid,
	"coordinates" jsonb NOT NULL,
	"state" text DEFAULT 'reserved' NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "forge_posting_identities" (
	"key" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"author_id" text NOT NULL,
	"login" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "forge_self_operations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"provider" text NOT NULL,
	"host" text NOT NULL,
	"repo_id" text NOT NULL,
	"kind" text NOT NULL,
	"target" text NOT NULL,
	"sha" text,
	"push_request_id" text,
	"task_id" text,
	"owner_key" text,
	"pr_evidence" jsonb,
	"dispatched_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "forge_tag_confirmations" (
	"id" text PRIMARY KEY,
	"inbox_id" uuid,
	"occurrence_key" text,
	"account_id" text NOT NULL,
	"provider" text NOT NULL,
	"authority" jsonb NOT NULL,
	"tag" text NOT NULL,
	"object_sha" text NOT NULL,
	"confirmed_sha" text,
	"task_id" text,
	"outcome" text,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"retry_last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "forge_tag_confirmations_claim_pair_check" CHECK (("claim_token" IS NULL) = ("claim_until" IS NULL)),
	CONSTRAINT "forge_tag_confirmations_retry_check" CHECK ("retry_attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "fork_spawn_attempts" (
	"attempt_id" text PRIMARY KEY,
	"demand_at" timestamp with time zone DEFAULT now() NOT NULL,
	"demand_order_id" text,
	"batch_id" text,
	"root_attempt_id" text NOT NULL,
	"task_id" text NOT NULL,
	"agent_id" integer NOT NULL,
	"runtime_id" text NOT NULL,
	"generation" integer NOT NULL,
	"incarnation" text NOT NULL,
	"repo_expiries" jsonb NOT NULL,
	"reissued" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source_session_id" text NOT NULL,
	"source_agent_id" integer NOT NULL,
	"capture_id" text,
	"capture_error" text,
	"runtime_command_id" text NOT NULL,
	"state" text NOT NULL,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"retry_last_error" text,
	CONSTRAINT "fork_spawn_attempts_claim_pair_check" CHECK (("claim_token" IS NULL) = ("claim_until" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "git_push_requests" (
	"id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"project_id" text NOT NULL,
	"runtime_id" text NOT NULL,
	"coordinator_agent_id" integer NOT NULL,
	"repo_url" text NOT NULL,
	"forge_repo_id" text,
	"git_provider" text NOT NULL,
	"default_branch" text NOT NULL,
	"branch" text NOT NULL,
	"expected_remote_head_sha" text,
	"code_target_epoch" integer,
	"origin" text NOT NULL,
	"owner_effect_id" text,
	"actor_user_id" text,
	"command" jsonb,
	"credential_reissue_of" text UNIQUE,
	"link_change_pending" boolean DEFAULT false NOT NULL,
	"credential_reissue_reason" text,
	"credential_user_fence" jsonb,
	"renewal_credential_user_fence" jsonb,
	"renewal_credential_principal" text,
	"credential_principal" text,
	"credential_fence" jsonb,
	"credential_identity" jsonb,
	"credential_expires_at" timestamp with time zone,
	"renewal_request_id" text,
	"renewal_command" jsonb,
	"renewal_credential_fence" jsonb,
	"renewal_credential_identity" jsonb,
	"renewal_delivered_at" timestamp with time zone,
	"timeout_seconds" integer NOT NULL,
	"state" text DEFAULT 'dispatching' NOT NULL,
	"dispatch_instance_id" text,
	"send_attempts" integer DEFAULT 0 NOT NULL,
	"head_sha" text,
	"attempted_head_sha" text,
	"error" text,
	"preparation_failure" text,
	"failure_cause" text,
	"error_class" text,
	"merge_check_base" text,
	"deadline_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"deadline_claim_token" text,
	"deadline_claim_until" timestamp with time zone,
	CONSTRAINT "git_push_requests_origin_check" CHECK ("origin" IN ('auto', 'manual', 'ssh', 'goal', 'publication')),
	CONSTRAINT "git_push_requests_state_check" CHECK ("state" IN ('dispatching', 'awaiting_result', 'running', 'succeeded', 'failed')),
	CONSTRAINT "git_push_requests_send_attempts_check" CHECK ("send_attempts" >= 0),
	CONSTRAINT "git_push_requests_preparation_failure_check" CHECK ("preparation_failure" IN ('credential')),
	CONSTRAINT "git_push_requests_failure_cause_check" CHECK ("failure_cause" IN ('credential_preparation_failed', 'push_not_started', 'runtime_no_report')),
	CONSTRAINT "git_push_requests_error_class_check" CHECK ("error_class" IS NULL OR ("state" = 'failed' AND "error_class" IN ('transient', 'permanent', 'conflict', 'remote_head_moved', 'credential_expired', 'credential_reissue_exhausted', 'redaction_capacity_exceeded', 'credential_key_retired', 'permission_denied', 'credential_rejected'))),
	CONSTRAINT "git_push_requests_terminal_check" CHECK (("state" IN ('succeeded', 'failed')) = ("completed_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "git_review_requests" (
	"project_id" text,
	"repo_url" text,
	"pr_number" integer,
	"link_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "git_review_requests_pkey" PRIMARY KEY("project_id","repo_url","pr_number","link_id")
);
--> statement-breakpoint
CREATE TABLE "github_app_install_states" (
	"nonce" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"user_id" text NOT NULL,
	"session_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "github_app_installation_reconciles" (
	"installation_id" text PRIMARY KEY,
	"generation" bigint DEFAULT 0 NOT NULL,
	"reconciled_generation" bigint DEFAULT 0 NOT NULL,
	"reconcile_seq" bigint DEFAULT 0 NOT NULL,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"retry_last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_app_installation_reconciles_generation_check" CHECK ("reconciled_generation" >= 0 AND "generation" >= "reconciled_generation" AND "reconcile_seq" >= 0),
	CONSTRAINT "github_app_installation_reconciles_retry_check" CHECK ("retry_attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "gitlab_instance_id_reservations" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"consumed_at" timestamp with time zone
);
--> statement-breakpoint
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
CREATE TABLE "goal_document_heads" (
	"id" text PRIMARY KEY,
	"goal_task_id" text NOT NULL,
	"staged_in_cycle" integer NOT NULL,
	"document_project_id" text NOT NULL,
	"document_id" text NOT NULL,
	"proposal_id" text NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "goal_document_heads_goal_proposal_uidx" UNIQUE("goal_task_id","proposal_id"),
	CONSTRAINT "goal_document_heads_generation_check" CHECK ("generation" > 0),
	CONSTRAINT "goal_document_heads_cycle_check" CHECK ("staged_in_cycle" > 0),
	CONSTRAINT "goal_document_heads_state_check" CHECK ("state" IN ('pending', 'published', 'discarded'))
);
--> statement-breakpoint
CREATE TABLE "hard_deletion_outcomes" (
	"id" text PRIMARY KEY,
	"kind" text NOT NULL,
	"account_id" text,
	"name" text NOT NULL,
	"requested_by_user_id" text,
	"audience_user_ids" jsonb DEFAULT '[]' NOT NULL,
	"abandoned_hooks" jsonb DEFAULT '[]' NOT NULL,
	"completed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hard_deletion_outcomes_kind_check" CHECK ("kind" IN ('project', 'account')),
	CONSTRAINT "hard_deletion_outcomes_target_check" CHECK (("kind" = 'project') = ("account_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "hard_deletion_requests" (
	"id" text PRIMARY KEY,
	"kind" text NOT NULL,
	"account_id" text NOT NULL,
	"project_id" text,
	"requested_by_user_id" text,
	"force_abandon_slack_canvases" boolean DEFAULT false NOT NULL,
	"force_abandon_slack_tokens" boolean DEFAULT false NOT NULL,
	"blocked_reason" text,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_not_before" timestamp with time zone,
	"retry_last_error" text,
	"audience_user_ids" jsonb DEFAULT '[]' NOT NULL,
	"abandoned_hooks" jsonb DEFAULT '[]' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hard_deletion_requests_kind_check" CHECK ("kind" IN ('project', 'account')),
	CONSTRAINT "hard_deletion_requests_target_check" CHECK (("kind" = 'project' AND "project_id" = "id") OR ("kind" = 'account' AND "project_id" IS NULL AND "account_id" = "id")),
	CONSTRAINT "hard_deletion_requests_blocked_check" CHECK ("blocked_reason" IS NULL OR "blocked_reason" IN ('canvas_cleanup_permanent', 'slack_token_revoke_blocked', 'failed')),
	CONSTRAINT "hard_deletion_requests_retry_check" CHECK ("retry_attempts" >= 0),
	CONSTRAINT "hard_deletion_requests_claim_pair_check" CHECK (("claim_token" IS NULL) = ("claim_until" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "images" (
	"id" uuid PRIMARY KEY,
	"blob_id" uuid NOT NULL UNIQUE,
	"user_id" text,
	"account_id" text,
	"role_id" text,
	"mime_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "images_one_owner_check" CHECK (num_nonnulls("user_id", "account_id", "role_id") = 1)
);
--> statement-breakpoint
CREATE TABLE "instance_settings" (
	"key" text PRIMARY KEY,
	"value" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "instance_settings_key_check" CHECK ("key" IN ('github_app', 'auth_config', 'telemetry', 'unc_cloud', 'private_forge_hosts')),
	CONSTRAINT "instance_settings_private_forge_hosts_shape" CHECK ("key" <> 'private_forge_hosts' OR (
        jsonb_typeof("value") = 'object'
        AND "value" ? 'rules'
        AND jsonb_typeof("value"->'rules') = 'array'
      )),
	CONSTRAINT "instance_settings_auth_config_shape" CHECK ("key" <> 'auth_config' OR (
        "value" ? 'revision'
        AND jsonb_typeof("value"->'revision') = 'number'
        AND "value"->>'revision' ~ '^[0-9]+$'
        AND ("value"->>'revision')::numeric <= 9007199254740991
      )),
	CONSTRAINT "instance_settings_github_app_encrypted" CHECK ("key" <> 'github_app' OR (
        jsonb_typeof("value") = 'object'
        AND "value"->>'clientSecretCiphertext' LIKE 'as1.%'
        AND "value"->>'privateKeyCiphertext' LIKE 'as1.%'
        AND ("value"->>'webhookSecretCiphertext' IS NULL OR "value"->>'webhookSecretCiphertext' LIKE 'as1.%')
        AND NOT ("value" ?| ARRAY['clientSecret', 'privateKey', 'webhookSecret'])
      )),
	CONSTRAINT "instance_settings_unc_cloud_encrypted" CHECK ("key" <> 'unc_cloud' OR (
        jsonb_typeof("value") = 'object'
        AND ("value"->>'client_secret_enc' IS NULL OR "value"->>'client_secret_enc' LIKE 'as1.%')
        AND ("value"->>'registration_access_token_enc' IS NULL OR "value"->>'registration_access_token_enc' LIKE 'as1.%')
        AND ("value" - ARRAY['registration_state', 'client_id', 'client_secret_enc', 'registration_access_token_enc', 'registration_client_uri', 'registered_url', 'pending_url', 'registered_at', 'registration_invalid_reason', 'registration_invalid_at', 'capabilities', 'capabilities_fetched_at', 'capabilities_client_id']) = '{}'::jsonb
      )),
	CONSTRAINT "instance_settings_telemetry_shape" CHECK ("key" <> 'telemetry' OR (
        jsonb_typeof("value") = 'object'
        AND "value" ?& ARRAY['instance_id', 'salt', 'last_sent_day', 'last_sent_at']
        AND jsonb_typeof("value"->'salt') = 'string'
      ))
);
--> statement-breakpoint
CREATE TABLE "integration_action_receipt_steps" (
	"id" text PRIMARY KEY,
	"provider_dispatch_started_at" timestamp with time zone,
	"provider_dispatch_lease_until" timestamp with time zone,
	"project_id" text NOT NULL,
	"receipt_id" text NOT NULL,
	"sequence" integer NOT NULL,
	"logical_region_kind" text NOT NULL,
	"logical_region_id" text NOT NULL,
	"logical_intent_hash" char(64) NOT NULL,
	"logical_intent" jsonb,
	"logical_step_key" char(64) NOT NULL,
	"state" text DEFAULT 'ready' NOT NULL,
	"provider_target_id" text,
	"provider_payload" jsonb,
	"provider_payload_hash" char(64),
	"dispatch_token" text,
	"dispatch_claim_expires_at" timestamp with time zone,
	"read_back_observation_id" text,
	"planned_observation_id" text,
	"dispatched_at" timestamp with time zone,
	"confirmed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "integration_action_receipt_steps_sequence_uidx" UNIQUE("receipt_id","sequence"),
	CONSTRAINT "integration_action_receipt_steps_logical_uidx" UNIQUE("receipt_id","logical_step_key"),
	CONSTRAINT "integration_action_receipt_steps_state_check" CHECK ("state" IN ('ready', 'dispatch_unknown', 'confirmed', 'superseded')),
	CONSTRAINT "integration_action_receipt_steps_sequence_check" CHECK ("sequence" > 0),
	CONSTRAINT "integration_action_receipt_steps_dispatch_check" CHECK (("state" = 'ready' AND "provider_target_id" IS NULL AND "provider_payload" IS NULL AND "provider_payload_hash" IS NULL AND "dispatched_at" IS NULL)
        OR ("state" = 'superseded')
        OR ("state" IN ('dispatch_unknown', 'confirmed') AND "provider_payload" IS NOT NULL AND "provider_payload_hash" IS NOT NULL AND "dispatched_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "integration_action_receipts" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"account_integration_id" text NOT NULL,
	"project_integration_id" text NOT NULL,
	"provider_scope_id" text,
	"idempotency_key" text NOT NULL,
	"actor_kind" text DEFAULT 'user' NOT NULL,
	"authorizing_user_id" text,
	"authorizing_agent_id" integer,
	"acting_task_project_id" text,
	"task_id" text,
	"task_cycle" integer,
	"agent_execution_generation" integer,
	"provider_operation" text NOT NULL,
	"target" text NOT NULL,
	"target_kind" text NOT NULL,
	"integration_entity_id" text,
	"document_binding_id" text,
	"lifecycle_revision" integer,
	"access_revision" integer,
	"binding_revision" integer,
	"project_binding_revision" integer,
	"document_binding_revision" integer,
	"base_document_revision_id" text,
	"base_observation_id" text,
	"merge_plan_hash" char(64),
	"merge_plan" jsonb,
	"prepared_payload" jsonb,
	"prepared_payload_hash" char(64) NOT NULL,
	"confirmed_provider_identity" text,
	"resulting_observation_id" text,
	"state" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_at" timestamp with time zone,
	"access_generation" integer,
	"principal_kind" text,
	"principal_id" text,
	"access_intent" text,
	"access_ordinal" integer,
	"access_key" text,
	"access_projected" boolean,
	"operation" text,
	"operation_generation" integer,
	"operation_ordinal" integer,
	"op_key" text,
	CONSTRAINT "integration_action_receipts_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "integration_action_receipts_idempotency_uidx" UNIQUE("project_integration_id","idempotency_key"),
	CONSTRAINT "integration_action_receipts_entity_scope_check" CHECK ("integration_entity_id" IS NULL OR "provider_scope_id" IS NOT NULL),
	CONSTRAINT "integration_action_receipts_state_check" CHECK ("state" IN ('ambiguous', 'confirmed')),
	CONSTRAINT "integration_action_receipts_actor_check" CHECK (("actor_kind" = 'user' AND "authorizing_user_id" IS NOT NULL AND "authorizing_agent_id" IS NULL AND "task_cycle" IS NULL AND "agent_execution_generation" IS NULL)
        OR ("actor_kind" = 'agent' AND "authorizing_user_id" IS NULL AND "authorizing_agent_id" IS NOT NULL AND "task_id" IS NOT NULL AND "task_cycle" > 0 AND "agent_execution_generation" >= 0)
        OR ("actor_kind" = 'system' AND "authorizing_user_id" IS NULL AND "authorizing_agent_id" IS NULL AND "task_id" IS NULL AND "acting_task_project_id" IS NULL AND "task_cycle" IS NULL AND "agent_execution_generation" IS NULL AND "document_binding_id" IS NOT NULL)),
	CONSTRAINT "integration_action_receipts_target_fence_check" CHECK (("integration_entity_id" IS NULL AND "document_binding_id" IS NULL AND "lifecycle_revision" IS NULL AND "access_revision" IS NULL AND "binding_revision" IS NULL)
        OR ("integration_entity_id" IS NOT NULL AND "document_binding_id" IS NOT NULL AND "lifecycle_revision" >= 0 AND ("access_revision" IS NULL OR "access_revision" >= 0) AND "binding_revision" >= 0)
        OR ("actor_kind" = 'system' AND "document_binding_id" IS NOT NULL AND ("lifecycle_revision" IS NULL OR "lifecycle_revision" >= 0) AND ("access_revision" IS NULL OR "access_revision" >= 0) AND ("binding_revision" IS NULL OR "binding_revision" >= 0))),
	CONSTRAINT "integration_action_receipts_target_kind_check" CHECK ("target_kind" = 'external' OR ("target_kind" = 'binding' AND "target" = "document_binding_id")),
	CONSTRAINT "integration_action_receipts_access_check" CHECK (("access_generation" IS NULL AND "principal_kind" IS NULL AND "principal_id" IS NULL AND "access_intent" IS NULL AND "access_ordinal" IS NULL AND "access_key" IS NULL)
        OR ("actor_kind" = 'system' AND "operation" IS NULL AND "access_generation" >= 1 AND "principal_kind" IN ('channel', 'user') AND length("principal_id") > 0 AND "access_intent" IN ('grant', 'revoke') AND "access_ordinal" >= 0
          AND "access_key" = 'canvas-access:' || "document_binding_id" || ':' || "access_generation" || ':' || "principal_kind" || ':' || "principal_id" || ':' || "access_ordinal")),
	CONSTRAINT "integration_action_receipts_operation_check" CHECK (("operation" IS NULL AND "operation_generation" IS NULL AND "operation_ordinal" IS NULL AND "op_key" IS NULL)
        OR ("actor_kind" = 'system' AND "operation" IN ('create', 'replace', 'rename', 'delete') AND "operation_generation" >= 1 AND "operation_ordinal" >= 0
          AND "op_key" = 'canvas-op:' || "document_binding_id" || ':' || "operation_generation" || ':' || "operation" || ':' || "operation_ordinal")),
	CONSTRAINT "integration_action_receipts_system_op_check" CHECK ("actor_kind" <> 'system' OR "access_key" IS NOT NULL OR "op_key" IS NOT NULL),
	CONSTRAINT "integration_action_receipts_confirmation_check" CHECK (("state" = 'confirmed') = ("confirmed_provider_identity" IS NOT NULL AND "confirmed_at" IS NOT NULL)),
	CONSTRAINT "integration_action_receipts_task_project_pair_check" CHECK (("task_id" IS NULL) = ("acting_task_project_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "integration_change_events" (
	"id" bigserial PRIMARY KEY,
	"account_id" text NOT NULL,
	"integration_id" text NOT NULL,
	"provider" "integration_provider" NOT NULL,
	"kind" text NOT NULL,
	"lifecycle_revision" integer NOT NULL,
	"access_revision" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"consumed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "integration_channel_context" (
	"seq" bigserial PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"task_channel_id" uuid NOT NULL,
	"source_inbox_id" uuid,
	"occurrence_key" text NOT NULL,
	"provider" text NOT NULL,
	"connection_key" text NOT NULL,
	"subject_key" text,
	"subject_revision" text,
	"actor" jsonb NOT NULL,
	"text" text NOT NULL,
	"text_truncated" boolean DEFAULT false NOT NULL,
	"original_bytes" integer NOT NULL,
	"event_type" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "integration_channel_context_text_bytes_check" CHECK (octet_length("text") <= 4096 AND "original_bytes" >= octet_length("text"))
);
--> statement-breakpoint
CREATE TABLE "integration_channel_rebinds" (
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"binding_id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"provider" text NOT NULL,
	"connection_key" text NOT NULL,
	"binding_revision" integer NOT NULL,
	"access_revision" integer NOT NULL,
	"disable_binding_rev_floor" integer,
	"disable_access_rev_floor" integer,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "integration_connection_defaults" (
	"account_id" text,
	"provider" text,
	"connection_key" text,
	"default_project_id" text NOT NULL,
	CONSTRAINT "integration_connection_defaults_pkey" PRIMARY KEY("account_id","provider","connection_key")
);
--> statement-breakpoint
CREATE TABLE "integration_delivery_attachments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"delivery_id" uuid NOT NULL,
	"index" integer NOT NULL,
	"descriptor" jsonb NOT NULL,
	"status" "integration_attachment_status" DEFAULT 'pending'::"integration_attachment_status" NOT NULL,
	"storage_key" text,
	"attachment_id" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text
);
--> statement-breakpoint
CREATE TABLE "integration_delivery_failures" (
	"outbox_id" uuid PRIMARY KEY,
	"task_id" text NOT NULL,
	"task_cycle" integer,
	"class" text NOT NULL,
	"error_code" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"processed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "integration_disclosure_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"task_id" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"source_channel_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"purpose" text NOT NULL,
	"target" jsonb NOT NULL,
	"covered_entities" jsonb NOT NULL,
	"scope" jsonb DEFAULT '{"kind":"exact_revision"}' NOT NULL,
	"consent_snapshot" jsonb,
	"destination_channel_ids" jsonb NOT NULL,
	"posted_messages" jsonb DEFAULT '[]' NOT NULL,
	"rich_unfurls" jsonb DEFAULT '[]' NOT NULL,
	"idempotency_key" text NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "integration_disclosure_grants_generation_check" CHECK ("generation" >= 1),
	CONSTRAINT "integration_disclosure_grants_scope_check" CHECK ("scope"->>'kind' = 'exact_revision'),
	CONSTRAINT "integration_disclosure_grants_purpose_check" CHECK ("purpose" IN ('result', 'summary'))
);
--> statement-breakpoint
CREATE TABLE "integration_entities" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"provider_scope_id" text NOT NULL,
	"account_integration_id" text,
	"entity_kind" text NOT NULL,
	"external_id" text NOT NULL,
	"availability" text DEFAULT 'available' NOT NULL,
	"removed_at" timestamp with time zone,
	"cached_display_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "integration_entities_scope_key_uidx" UNIQUE("provider_scope_id","entity_kind","external_id"),
	CONSTRAINT "integration_entities_scope_id_uidx" UNIQUE("provider_scope_id","id"),
	CONSTRAINT "integration_entities_kind_check" CHECK (length("entity_kind") > 0),
	CONSTRAINT "integration_entities_external_id_check" CHECK (length("external_id") > 0),
	CONSTRAINT "integration_entities_availability_check" CHECK ("availability" IN ('available', 'unavailable', 'removed')),
	CONSTRAINT "integration_entities_removed_check" CHECK (("availability" = 'removed') = ("removed_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "integration_inbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"provider" text NOT NULL,
	"connection_key" text NOT NULL,
	"occurrence_id" text NOT NULL,
	"payload_hash" char(64) NOT NULL,
	"task_id" text,
	"event_class" "integration_event_class" NOT NULL,
	"event_type" text NOT NULL,
	"event_subtype" text,
	"subject_key" text,
	"conversation_key" text,
	"parent_subject_key" text,
	"subject_revision" text,
	"is_delete" boolean DEFAULT false NOT NULL,
	"reopen_authority" boolean DEFAULT true NOT NULL,
	"routing_keys" jsonb DEFAULT '[]' NOT NULL,
	"actor" jsonb NOT NULL,
	"envelope" jsonb NOT NULL,
	"payload" jsonb NOT NULL,
	"capability_target" jsonb,
	"explicit_target" jsonb,
	"attachments" jsonb,
	"access_target" jsonb NOT NULL,
	"target_subscription_id" uuid,
	"received_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "integration_inbox_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"inbox_id" uuid NOT NULL,
	"account_id" text NOT NULL,
	"create_project_id" text,
	"destination_project_id" text,
	"status" "integration_delivery_status" DEFAULT 'pending'::"integration_delivery_status" NOT NULL,
	"hold_until" timestamp with time zone,
	"routing_trace" jsonb DEFAULT '[]' NOT NULL,
	"receipt_id" uuid,
	"decision" "integration_decision",
	"reason" text,
	"task_id" text,
	"failure_owner_task_id" text,
	"candidates" jsonb DEFAULT '[]' NOT NULL,
	"selected_subscription_id" uuid,
	"selected_loop_id" uuid,
	"selected_revision_id" uuid,
	"subscription_snapshot" jsonb,
	"rendered_intent" jsonb,
	"subject_key" text,
	"canonical_delivery_id" uuid,
	"input_rearmed_at" timestamp with time zone,
	"applied_revision" text,
	"pending_input_id" text,
	"decision_key" text,
	"decision_intake_key" text,
	"decision_group_id" uuid,
	"decision_sequence" integer,
	"decision_runtime_settled_at" timestamp with time zone,
	"decision_reserved" boolean DEFAULT false NOT NULL,
	"decision_state" jsonb,
	"decision_policy" jsonb,
	"decision_due_at" timestamp with time zone,
	"decision_claim_token" text,
	"decision_claim_until" timestamp with time zone,
	"decision_retry_attempts" integer DEFAULT 0 NOT NULL,
	"decision_retry_not_before" timestamp with time zone,
	"decision_retry_last_error" text,
	"decision_retry_first_failed_at" timestamp with time zone,
	"decision_retry_gave_up_at" timestamp with time zone,
	"activation_gate" jsonb,
	"events_loop_id" uuid,
	"decision_generation" integer DEFAULT 0 NOT NULL,
	"repeat_counted_task_id" text,
	"decision_activated_at" timestamp with time zone,
	"decision_activation" jsonb,
	"wake_bot_entity_id" text,
	"wake_bot_sponsor_user_id" text,
	"decision_expires_at" timestamp with time zone,
	"identity_hold_active" boolean DEFAULT false NOT NULL,
	"identity_key" text,
	"identity_group_id" uuid,
	"identity_generation" integer DEFAULT 0 NOT NULL,
	"identity_expires_at" timestamp with time zone,
	"prepared_occurrence" jsonb,
	"admitted_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"settled_at" timestamp with time zone,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_not_before" timestamp with time zone,
	"retry_last_error" text,
	"retry_first_failed_at" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	CONSTRAINT "integration_inbox_deliveries_decision_lease_check" CHECK (("decision_claim_token" IS NULL) = ("decision_claim_until" IS NULL)),
	CONSTRAINT "integration_inbox_deliveries_decision_sequence_check" CHECK ("decision_sequence" IS NULL OR "decision_sequence" > 0),
	CONSTRAINT "integration_inbox_deliveries_decision_reservation_check" CHECK (NOT "decision_reserved" OR ("decision_group_id" IS NULL AND "decision_key" IS NOT NULL AND "decision_state" IS NOT NULL)),
	CONSTRAINT "integration_inbox_deliveries_decision_frontiers_check" CHECK ("decision_state" IS NULL OR (
      ("decision_state"->>'nextSequence')::integer > 0
      AND ("decision_state"->>'drainedThrough')::integer >= 0
      AND ("decision_state"->>'drainedThrough')::integer < ("decision_state"->>'nextSequence')::integer
      AND ("decision_state"->>'runtimeThrough')::integer >= 0
      AND ("decision_state"->>'runtimeThrough')::integer <= ("decision_state"->>'drainedThrough')::integer
      AND ("decision_state"->>'fallbackThrough')::integer >= 0
      AND ("decision_state"->>'fallbackThrough')::integer < ("decision_state"->>'nextSequence')::integer
    )),
	CONSTRAINT "integration_inbox_deliveries_decision_selected_check" CHECK ("decision_state"->>'phase' NOT IN ('selected', 'activating') OR (
      "decision_reserved" AND "decision_state"->'outcome' <> 'null'::jsonb AND "decision_state"->'actor' <> 'null'::jsonb
    )),
	CONSTRAINT "integration_inbox_deliveries_identity_active_check" CHECK ("identity_hold_active" = ("status"::text = 'awaiting_identity')),
	CONSTRAINT "integration_inbox_deliveries_identity_fields_check" CHECK (NOT "identity_hold_active" OR ("identity_key" IS NOT NULL AND "identity_expires_at" IS NOT NULL)),
	CONSTRAINT "integration_inbox_deliveries_claim_pair_check" CHECK (("claim_token" IS NULL) = ("claim_until" IS NULL)),
	CONSTRAINT "integration_inbox_deliveries_retry_check" CHECK ("retry_attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "integration_loop_seed_demands" (
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"project_id" text NOT NULL,
	"provider" text NOT NULL,
	"connection_key" text NOT NULL,
	"transaction_id" bigint DEFAULT txid_current() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "integration_loop_seed_states" (
	"project_id" text,
	"provider" text,
	"connection_key" text,
	"schema_version" integer DEFAULT 0 NOT NULL,
	"catalog_version" integer DEFAULT 0 NOT NULL,
	"retry_after" timestamp with time zone,
	CONSTRAINT "integration_loop_seed_states_pkey" PRIMARY KEY("project_id","provider","connection_key")
);
--> statement-breakpoint
CREATE TABLE "integration_oauth_tokens" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"provider" "integration_provider" NOT NULL,
	"account_integration_id" text NOT NULL CONSTRAINT "integration_oauth_tokens_integration_uidx" UNIQUE,
	"expires_at" timestamp with time zone,
	"token_endpoint" text,
	"credential_revision" integer DEFAULT 0 NOT NULL,
	"refresh_lease_id" text,
	"refresh_lease_until" timestamp with time zone,
	"refresh_runtime_id" text,
	"needs_reauth_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "integration_oauth_tokens_provider_check" CHECK ("provider" = 'mcp')
);
--> statement-breakpoint
CREATE TABLE "integration_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"provider_dispatch_started_at" timestamp with time zone,
	"provider_dispatch_lease_until" timestamp with time zone,
	"account_id" text NOT NULL,
	"project_id" text,
	"subject_kind" text DEFAULT 'task_channel' NOT NULL,
	"recipient_provider_user_id" text,
	"principal_user_id" text,
	"identity_hold_id" uuid,
	"user_notice_id" uuid,
	"disclosure_grant_id" uuid,
	"disclosure_generation" integer,
	"origin_channel" text,
	"provider_checkpoint" jsonb,
	"task_cycle" integer,
	"task_id" text,
	"delivery_id" uuid,
	"channel_id" uuid,
	"destination" jsonb NOT NULL,
	"access_revision" integer,
	"binding_revision" integer,
	"op" text NOT NULL,
	"payload" jsonb NOT NULL,
	"actor" jsonb,
	"quota_cap_key" text,
	"idempotency_key" text NOT NULL,
	"marker" text,
	"root_claim_id" uuid,
	"status" text DEFAULT 'pending' NOT NULL,
	"lifecycle_seq" integer,
	"lane_role" text,
	"root_generation" integer,
	"resolution" text,
	"resolved_at" timestamp with time zone,
	"resend_count" integer DEFAULT 0 NOT NULL,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_expires_at" timestamp with time zone,
	"retry_first_failed_at" timestamp with time zone,
	"reconcile_first_failed_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"retry_after" timestamp with time zone,
	"last_error_code" text,
	"reconcile_due_at" timestamp with time zone,
	"reconcile_claim_token" text,
	"reconcile_claim_expires_at" timestamp with time zone,
	"reconcile_attempts" integer DEFAULT 0 NOT NULL,
	"reconcile_retry_after" timestamp with time zone,
	"reconcile_last_error_code" text,
	"depends_on_op_id" uuid,
	"provider_message_id" text,
	"receipt" jsonb,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "integration_outbox_subject_check" CHECK (("subject_kind" = 'task_channel' AND "task_id" IS NOT NULL AND "delivery_id" IS NULL AND "identity_hold_id" IS NULL AND "user_notice_id" IS NULL AND "principal_user_id" IS NULL AND "project_id" IS NOT NULL)
        OR ("subject_kind" = 'pre_task' AND "task_id" IS NULL AND "delivery_id" IS NOT NULL AND "identity_hold_id" IS NULL AND "user_notice_id" IS NULL AND "principal_user_id" IS NULL AND "project_id" IS NOT NULL)
        OR ("subject_kind" IN ('connection_user','connection_identity') AND "task_id" IS NULL AND "delivery_id" IS NULL AND (("identity_hold_id" IS NOT NULL AND "user_notice_id" IS NULL) OR ("identity_hold_id" IS NULL AND "user_notice_id" IS NOT NULL)) AND "project_id" IS NULL AND "principal_user_id" IS NULL)
        OR ("subject_kind" = 'provider_projection' AND "task_id" IS NOT NULL AND "project_id" IS NOT NULL AND "delivery_id" IS NULL AND "identity_hold_id" IS NULL AND "user_notice_id" IS NULL AND "principal_user_id" IS NULL AND "disclosure_grant_id" IS NULL)
        OR ("subject_kind" = 'task_user' AND "task_id" IS NOT NULL AND "project_id" IS NOT NULL AND "delivery_id" IS NULL AND "channel_id" IS NULL AND "identity_hold_id" IS NULL AND "user_notice_id" IS NULL AND "principal_user_id" IS NOT NULL)),
	CONSTRAINT "integration_outbox_channel_subject_check" CHECK (("subject_kind" = 'task_channel' AND "channel_id" IS NOT NULL)
        OR ("subject_kind" IN ('pre_task', 'connection_identity', 'connection_user', 'task_user', 'provider_projection') AND "channel_id" IS NULL)),
	CONSTRAINT "integration_outbox_identity_prompt_check" CHECK (("subject_kind" IN ('connection_user','connection_identity') AND "recipient_provider_user_id" IS NOT NULL AND (("op" = 'identity_prompt' AND "identity_hold_id" IS NOT NULL) OR ("op" = 'user_notice' AND "user_notice_id" IS NOT NULL AND "origin_channel" IS NULL)))
        OR ("subject_kind" = 'task_user' AND "op" = 'open_private_channel' AND "recipient_provider_user_id" IS NOT NULL AND "origin_channel" IS NULL)
        OR ("subject_kind" NOT IN ('connection_identity','connection_user','task_user') AND "op" NOT IN ('identity_prompt','user_notice','open_private_channel') AND "recipient_provider_user_id" IS NULL AND "origin_channel" IS NULL)),
	CONSTRAINT "integration_outbox_disclosure_check" CHECK (("disclosure_grant_id" IS NULL AND "disclosure_generation" IS NULL) OR ("disclosure_grant_id" IS NOT NULL AND "disclosure_generation" IS NOT NULL AND "disclosure_generation" >= 1 AND "subject_kind" = 'task_channel')),
	CONSTRAINT "integration_outbox_claim_pair_check" CHECK (("claim_token" IS NULL) = ("claim_expires_at" IS NULL)),
	CONSTRAINT "integration_outbox_reconcile_claim_pair_check" CHECK (("reconcile_claim_token" IS NULL) = ("reconcile_claim_expires_at" IS NULL)),
	CONSTRAINT "integration_outbox_attempts_check" CHECK ("attempts" >= 0 AND "reconcile_attempts" >= 0 AND "resend_count" >= 0),
	CONSTRAINT "integration_outbox_root_generation_check" CHECK ("root_generation" IS NULL OR "root_generation" >= 0),
	CONSTRAINT "integration_outbox_root_subject_check" CHECK ("op" <> 'create_root' OR ("channel_id" IS NOT NULL AND "root_generation" IS NOT NULL AND "marker" IS NOT NULL)),
	CONSTRAINT "integration_outbox_status_check" CHECK ("status" IN ('pending', 'sending', 'sent', 'unconfirmed', 'failed', 'superseded')),
	CONSTRAINT "integration_outbox_op_check" CHECK ("op" IN ('create_root', 'post', 'update', 'delete', 'reaction', 'status', 'upload', 'result_card', 'callback', 'identity_prompt', 'user_notice', 'open_private_channel', 'unfurl', 'closure_notice')),
	CONSTRAINT "integration_outbox_lane_role_check" CHECK ("lane_role" IS NULL OR "lane_role" IN ('transition', 'terminal', 'converge')),
	CONSTRAINT "integration_outbox_lane_check" CHECK (COALESCE(("lane_role" IS NULL AND "lifecycle_seq" IS NULL AND "op" <> 'closure_notice') OR ("lane_role" IN ('transition', 'terminal') AND "lifecycle_seq" > 0 AND "channel_id" IS NOT NULL AND ("op" IN ('status', 'result_card') OR ("lane_role" = 'terminal' AND "op" = 'closure_notice'))) OR ("lane_role" = 'converge' AND "lifecycle_seq" IS NULL AND "channel_id" IS NOT NULL AND "op" = 'status'), false)),
	CONSTRAINT "integration_outbox_resolution_check" CHECK ("resolution" IS NULL OR "resolution" IN ('dismissed', 'resent'))
);
--> statement-breakpoint
CREATE TABLE "integration_provider_health" (
	"account_id" text,
	"provider" text,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"episode_started_at" timestamp with time zone,
	"last_failure_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	CONSTRAINT "integration_provider_health_pkey" PRIMARY KEY("account_id","provider"),
	CONSTRAINT "integration_provider_health_failures_check" CHECK ("consecutive_failures" >= 0)
);
--> statement-breakpoint
CREATE TABLE "integration_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"provider" text NOT NULL,
	"connection_key" text NOT NULL,
	"occurrence_id" text NOT NULL,
	"payload_hash" char(64) NOT NULL,
	"event_class" text,
	"owner_task_id" text,
	"subject_key" text,
	"action_key" text,
	"action_result" jsonb,
	"decision" "integration_decision",
	"reason" text,
	"task_id" text,
	"tombstone" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "integration_status_refreshes" (
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"task_id" text PRIMARY KEY,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "integration_subjects" (
	"account_id" text,
	"provider" text,
	"connection_key" text,
	"subject_key" text,
	"canonical_delivery_id" uuid,
	"reopen_authority" boolean DEFAULT true NOT NULL,
	"winning_revision" text,
	"winning_content" jsonb,
	"tombstone" boolean DEFAULT false NOT NULL,
	"handoff" "integration_subject_handoff" DEFAULT 'none'::"integration_subject_handoff" NOT NULL,
	"task_id" text,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"pending_input_id" text,
	"mailbox_entry_id" uuid,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "integration_subjects_pkey" PRIMARY KEY("account_id","provider","connection_key","subject_key")
);
--> statement-breakpoint
CREATE TABLE "integration_user_notices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"provider" text NOT NULL,
	"connection_key" text NOT NULL,
	"principal_user_id" text NOT NULL,
	"recipient_provider_user_id" text NOT NULL,
	"source_task_id" text,
	"source_channel_id" uuid,
	"source_project_id" text,
	"access_target" jsonb NOT NULL,
	"body" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "integration_user_notices_source_check" CHECK (("source_task_id" IS NULL AND "source_channel_id" IS NULL AND "source_project_id" IS NULL) OR ("source_task_id" IS NOT NULL AND "source_project_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "invitations" (
	"id" text PRIMARY KEY,
	"redeem_token" text UNIQUE,
	"organization_id" text NOT NULL,
	"email" text NOT NULL,
	"handle" text,
	"role" text,
	"status" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"inviter_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "kbs_account_creations" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"account_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mcp_config_deliveries" (
	"agent_id" integer PRIMARY KEY,
	"runtime_id" text NOT NULL,
	"execution_generation" integer NOT NULL,
	"spawn_incarnation_id" text NOT NULL,
	"revision" bigint NOT NULL,
	"command_id" text NOT NULL,
	"servers" jsonb NOT NULL,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_not_before" timestamp with time zone,
	"retry_last_error" text
);
--> statement-breakpoint
CREATE TABLE "mcp_oauth_pending" (
	"state" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"account_integration_id" text NOT NULL,
	"initiator_user_id" text,
	"initiator_session_id" text,
	"code_verifier_ciphertext" text NOT NULL,
	"token_endpoint" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"lifecycle_revision" integer NOT NULL,
	"resource" text NOT NULL,
	"authorization_server_url" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "members" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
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
	"content" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"read_only" boolean DEFAULT false NOT NULL,
	"visibility" integer DEFAULT 15 NOT NULL,
	"created_by_agent_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"migrated_to_rule_at" timestamp with time zone,
	"description_vec" tsvector GENERATED ALWAYS AS (setweight(unc_search_vec(coalesce(description, '')), 'A')) STORED,
	"description_embedding" vector(384),
	CONSTRAINT "memories_visibility_range" CHECK (("visibility" & 4) = 4 AND "visibility" >= 4 AND "visibility" <= 15)
);
--> statement-breakpoint
CREATE TABLE "memory_calls" (
	"event_id" text,
	"project_id" text,
	"task_id" text NOT NULL,
	"agent_id" integer,
	"tool" text NOT NULL,
	"memory_seq" integer,
	"result_seqs" integer[],
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "memory_calls_pkey" PRIMARY KEY("event_id","project_id")
);
--> statement-breakpoint
CREATE TABLE "memory_changelog" (
	"id" text PRIMARY KEY,
	"memory_id" text,
	"status" "memory_changelog_status" DEFAULT 'applied'::"memory_changelog_status" NOT NULL,
	"stage_id" text,
	"staged_goal_task_id" text,
	"project_id" text,
	"seq" integer,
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
CREATE TABLE "memory_graph_dirty" (
	"project_id" text,
	"memory_id" text,
	"revision" bigint DEFAULT nextval('memory_graph_dirty_revision_seq') NOT NULL,
	CONSTRAINT "memory_graph_dirty_pkey" PRIMARY KEY("project_id","memory_id")
);
--> statement-breakpoint
CREATE TABLE "memory_graph_work" (
	"project_id" text PRIMARY KEY,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"retry_last_error" text,
	"dirty_since" timestamp with time zone,
	"written_at" timestamp with time zone,
	"revision" bigint NOT NULL,
	"available_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone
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
CREATE TABLE "memory_seq_counters" (
	"project_id" text PRIMARY KEY,
	"next_seq" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memory_stage_chunks" (
	"id" text PRIMARY KEY,
	"stage_id" text NOT NULL,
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
CREATE TABLE "memory_stage_contributions" (
	"goal_stage_id" text,
	"origin_stage_id" text,
	"origin_task_id" text NOT NULL,
	CONSTRAINT "memory_stage_contributions_pkey" PRIMARY KEY("goal_stage_id","origin_stage_id")
);
--> statement-breakpoint
CREATE TABLE "memory_stages" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"owner_task_id" text NOT NULL,
	"cycle" integer NOT NULL,
	"memory_id" text,
	"seq" integer NOT NULL,
	"op" text NOT NULL,
	"status" "memory_stage_status" DEFAULT 'pending'::"memory_stage_status" NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"base_kind" text NOT NULL,
	"base_stage_id" text,
	"base_version" integer,
	"base_revision" integer,
	"base_description" text,
	"base_content" text,
	"base_kind_id" text,
	"base_visibility" integer,
	"description" text NOT NULL,
	"content" text NOT NULL,
	"kind_id" text NOT NULL,
	"visibility" integer DEFAULT 15 NOT NULL,
	"references" jsonb DEFAULT '[]' NOT NULL,
	"description_vec" tsvector GENERATED ALWAYS AS (setweight(unc_search_vec(coalesce(description, '')), 'A')) STORED,
	"description_embedding" vector(384),
	"index_digest" text,
	"conflict" jsonb,
	"applied_base_description" text,
	"applied_base_content" text,
	"applied_base_kind_id" text,
	"applied_base_visibility" integer,
	"applied_description" text,
	"applied_content" text,
	"applied_kind_id" text,
	"applied_visibility" integer,
	"applied_version" text,
	"settle_reason" text,
	"settled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_stages_revision_check" CHECK ("revision" >= 1)
);
--> statement-breakpoint
CREATE TABLE "notice_dismissals" (
	"user_id" text,
	"notice_key" text,
	"fingerprint" text NOT NULL,
	"muted_until" timestamp with time zone NOT NULL,
	CONSTRAINT "notice_dismissals_pkey" PRIMARY KEY("user_id","notice_key")
);
--> statement-breakpoint
CREATE TABLE "onboarding_progress" (
	"id" integer PRIMARY KEY DEFAULT 1,
	"user_id" text NOT NULL,
	"account_id" text,
	"runtime_id" text,
	"step" text DEFAULT 'organization' NOT NULL,
	"sources" jsonb DEFAULT '{"github":false,"gitlab":false,"pat":false}' NOT NULL,
	"draft" jsonb DEFAULT '{"substep":"repository","source":"pat","integrationId":"","connectRepository":true,"slug":"","repoUrl":"","defaultBranch":"main","gitProvider":"github"}' NOT NULL,
	"last_github_outcome" jsonb,
	"revision" integer DEFAULT 0 NOT NULL,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "onboarding_singleton" CHECK ("id" = 1),
	CONSTRAINT "onboarding_step" CHECK ("step" in ('organization','runtime','connect','git','project'))
);
--> statement-breakpoint
CREATE TABLE "owner_notification_intents" (
	"id" text PRIMARY KEY,
	"materialize_retry_attempts" integer DEFAULT 0 NOT NULL,
	"materialize_retry_first_failed_at" timestamp with time zone,
	"materialize_retry_not_before" timestamp with time zone,
	"materialize_retry_gave_up_at" timestamp with time zone,
	"materialize_retry_last_error" text,
	"settlement_reason" text,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"finding_id" text NOT NULL,
	"decision_id" text NOT NULL CONSTRAINT "owner_notification_intents_decision_uidx" UNIQUE,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"consumed_at" timestamp with time zone,
	"materialize_at" timestamp with time zone DEFAULT now(),
	"materialize_claim_token" text,
	"materialize_claim_until" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "pending_agent_inputs" (
	"id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"target_agent_id" integer NOT NULL,
	"payload" text NOT NULL,
	"kind" text NOT NULL,
	"ref_id" text,
	"document_manifest" jsonb,
	"covered_attachment_notices" jsonb,
	"materialization" jsonb,
	"chat_origin" jsonb,
	"triggering_event_id" text,
	"notification_id" text,
	"integration_delivery_id" uuid,
	"source_child_task_id" text,
	"interrupt_after_input" boolean DEFAULT false NOT NULL,
	"dispatch_claimed_at" timestamp with time zone,
	"delivery_attempt_id" text,
	"sent_spawn_incarnation_id" text,
	"content_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"dispatch_guard" jsonb,
	CONSTRAINT "pending_agent_inputs_payload_bytes_check" CHECK (octet_length("payload") <= 262144),
	CONSTRAINT "pending_agent_inputs_dispatch_claim_shape_check" CHECK (("dispatch_claimed_at" IS NULL AND "delivery_attempt_id" IS NULL AND "sent_spawn_incarnation_id" IS NULL) OR ("dispatch_claimed_at" IS NOT NULL AND "delivery_attempt_id" IS NOT NULL AND "sent_spawn_incarnation_id" IS NOT NULL)),
	CONSTRAINT "pending_agent_inputs_goal_child_shape_check" CHECK (("kind" IN ('goal_child_notice', 'child_status_notice')) = ("source_child_task_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "pending_input_cancellations" (
	"id" text PRIMARY KEY,
	"agent_id" integer NOT NULL,
	"runtime_id" text NOT NULL,
	"spawn_incarnation_id" text NOT NULL,
	"delivery_attempt_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"last_error" text,
	CONSTRAINT "pending_input_cancellations_claim_pair_check" CHECK (("claim_token" IS NULL) = ("claim_until" IS NULL)),
	CONSTRAINT "pending_input_cancellations_attempt_count_check" CHECK ("attempt_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "plans" (
	"id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"content" text NOT NULL,
	"approval_status" text NOT NULL,
	"cycle" integer NOT NULL,
	"revision" integer NOT NULL,
	"is_current" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"content_vec" tsvector GENERATED ALWAYS AS (setweight(unc_search_vec(coalesce(content, '')), 'D')) STORED,
	CONSTRAINT "plans_task_id_uidx" UNIQUE("task_id","id"),
	CONSTRAINT "plans_task_cycle_revision_uidx" UNIQUE("task_id","cycle","revision"),
	CONSTRAINT "plans_cycle_check" CHECK ("cycle" >= 1),
	CONSTRAINT "plans_revision_check" CHECK ("revision" >= 1)
);
--> statement-breakpoint
CREATE TABLE "poll_guardrail_episodes" (
	"id" text PRIMARY KEY,
	"retention_retry_attempts" integer DEFAULT 0 NOT NULL,
	"retention_retry_first_failed_at" timestamp with time zone,
	"retention_retry_not_before" timestamp with time zone,
	"retention_retry_gave_up_at" timestamp with time zone,
	"retention_retry_last_error" text,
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
	"retention_due_at" timestamp with time zone,
	"retention_claim_token" text,
	"retention_claim_until" timestamp with time zone,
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
CREATE TABLE "pr_reconciles" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"repo_id" text NOT NULL,
	"pr_number" integer NOT NULL,
	"task_id" text,
	"generation" bigint DEFAULT 0 NOT NULL,
	"reconciled_generation" bigint DEFAULT 0 NOT NULL,
	"hint_closed_at" timestamp with time zone,
	"hint_merged_at" timestamp with time zone,
	"hint_transition_updated_at" timestamp with time zone,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"retry_last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pr_reconciles_retry_check" CHECK ("retry_attempts" >= 0),
	CONSTRAINT "pr_reconciles_claim_pair_check" CHECK (("claim_token" IS NULL) = ("claim_until" IS NULL)),
	CONSTRAINT "pr_reconciles_generation_check" CHECK ("reconciled_generation" >= 0 AND "generation" >= "reconciled_generation"),
	CONSTRAINT "pr_reconciles_number_check" CHECK ("pr_number" > 0)
);
--> statement-breakpoint
CREATE TABLE "presented_artifact_failures" (
	"present_id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"agent_id" integer NOT NULL,
	"error" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_artifact_serials" (
	"project_id" text PRIMARY KEY,
	"value" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_branch_rules" (
	"project_id" text,
	"repo_url" text NOT NULL,
	"git_provider" text NOT NULL,
	"branch" text,
	"requires_signed_commits" boolean,
	"read_error" text,
	"checked_at" timestamp with time zone NOT NULL,
	CONSTRAINT "project_branch_rules_pkey" PRIMARY KEY("project_id","branch")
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
CREATE TABLE "project_hook_cleanups" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text,
	"provider" text NOT NULL,
	"repo_url" text NOT NULL,
	"hook_id" text NOT NULL,
	"registration_id" text,
	"deletion_request_id" text,
	"completed_at" timestamp with time zone,
	"outcome" text,
	"provider_dispatch_started_at" timestamp with time zone,
	"provider_dispatch_lease_until" timestamp with time zone,
	"orphan_reported_at" timestamp with time zone,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"retry_last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_hook_cleanups_retry_check" CHECK ("retry_attempts" >= 0),
	CONSTRAINT "project_hook_cleanups_claim_pair_check" CHECK (("claim_token" IS NULL) = ("claim_until" IS NULL)),
	CONSTRAINT "project_hook_cleanups_outcome_check" CHECK ("outcome" IS NULL OR "outcome" IN ('deleted', 'cancelled', 'gave_up'))
);
--> statement-breakpoint
CREATE TABLE "project_hook_reconciles" (
	"project_id" text PRIMARY KEY,
	"demand_generation" bigint DEFAULT 0 NOT NULL,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"retry_last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_hook_reconciles_retry_check" CHECK ("retry_attempts" >= 0),
	CONSTRAINT "project_hook_reconciles_claim_pair_check" CHECK (("claim_token" IS NULL) = ("claim_until" IS NULL)),
	CONSTRAINT "project_hook_reconciles_generation_check" CHECK ("demand_generation" >= 0)
);
--> statement-breakpoint
CREATE TABLE "project_integrations" (
	"id" text PRIMARY KEY,
	"teardown_retry_attempts" integer DEFAULT 0 NOT NULL,
	"teardown_retry_first_failed_at" timestamp with time zone,
	"teardown_retry_not_before" timestamp with time zone,
	"teardown_retry_gave_up_at" timestamp with time zone,
	"teardown_retry_last_error" text,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"account_integration_id" text NOT NULL,
	"runtime_id" text,
	"workflow_id" text NOT NULL,
	"disabled_at" timestamp with time zone,
	"disabled_reason" "integration_disabled_reason",
	"binding_revision" integer DEFAULT 0 NOT NULL,
	"settings_revision" integer DEFAULT 0 NOT NULL,
	"teardown_pending_at" timestamp with time zone,
	"teardown_next_attempt_at" timestamp with time zone,
	"teardown_last_attempt_at" timestamp with time zone,
	"created_by" text NOT NULL,
	"teardown_claim_token" text,
	"teardown_claim_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_integrations_account_project_id_uidx" UNIQUE("account_id","project_id","id"),
	CONSTRAINT "project_integrations_account_project_integration_id_uidx" UNIQUE("account_id","project_id","account_integration_id","id"),
	CONSTRAINT "project_integrations_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "project_integrations_disabled_shape_check" CHECK ((disabled_at IS NULL) = (disabled_reason IS NULL)),
	CONSTRAINT "project_integrations_binding_revision_check" CHECK ("binding_revision" >= 0)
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
CREATE TABLE "project_loop_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"loop_id" uuid NOT NULL,
	"project_id" text NOT NULL,
	"revision_number" integer NOT NULL,
	"action" "loop_action" NOT NULL,
	"workflow_id" text,
	"runtime_id" text,
	"run_as_user_id" text,
	"workflow_kind" text,
	"runtime_routing" text DEFAULT 'runtime' NOT NULL,
	"label_id" text,
	"config" jsonb NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "project_loop_revisions_create_setup_check" CHECK ("action" = 'follow_up' OR ("workflow_id" IS NOT NULL AND "run_as_user_id" IS NOT NULL AND "workflow_kind" IS NOT NULL)),
	CONSTRAINT "project_loop_revisions_runtime_routing_check" CHECK ("runtime_routing" IN ('runtime', 'initiator')),
	CONSTRAINT "project_loop_revisions_workflow_kind_check" CHECK ("workflow_kind" IS NULL OR "workflow_kind" IN ('regular', 'collab')),
	CONSTRAINT "project_loop_revisions_config_action_check" CHECK ("config"->>'action' = "action"::text),
	CONSTRAINT "project_loop_revisions_number_check" CHECK ("revision_number" > 0)
);
--> statement-breakpoint
CREATE TABLE "project_loops" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"action" "loop_action" NOT NULL,
	"system_key" text,
	"seed_version" integer,
	"seed_definition_hash" text,
	"seed_enabled_override" boolean,
	"deletable" boolean DEFAULT true NOT NULL,
	"deleted_at" timestamp with time zone,
	"current_revision_id" uuid,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "project_loops_project_id_id_unique" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "project_members" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"user_id" text NOT NULL,
	"responsibility" text,
	"git_email" text,
	"in_directory" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_models" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"model_match" text NOT NULL,
	"auto_compact_tokens" integer NOT NULL,
	"max_compactions" integer NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_models_model_match_check" CHECK (char_length("model_match") <= 255 AND "model_match" = btrim("model_match")),
	CONSTRAINT "project_models_auto_compact_tokens_check" CHECK ("auto_compact_tokens" BETWEEN 100000 AND 1000000),
	CONSTRAINT "project_models_max_compactions_check" CHECK ("max_compactions" BETWEEN 1 AND 100)
);
--> statement-breakpoint
CREATE TABLE "project_quota_policy_work" (
	"project_id" text PRIMARY KEY,
	"after_task_id" text,
	"available_at" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"retry_last_error" text,
	"claim_token" text,
	"claim_until" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "project_routing_keys" (
	"account_id" text,
	"provider" text,
	"connection_key" text,
	"routing_key" text,
	"project_id" text NOT NULL,
	CONSTRAINT "project_routing_keys_pkey" PRIMARY KEY("account_id","provider","connection_key","routing_key")
);
--> statement-breakpoint
CREATE TABLE "project_serials" (
	"project_id" text,
	"kind" "project_serial_kind",
	"value" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "project_serials_pkey" PRIMARY KEY("project_id","kind")
);
--> statement-breakpoint
CREATE TABLE "project_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"loop_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"authority_kind" text NOT NULL,
	"authority_config" jsonb NOT NULL,
	"connection_key" text NOT NULL,
	"event_types" text[] NOT NULL,
	"subtype" text,
	"filter" jsonb DEFAULT '{}' NOT NULL,
	"routing_key" text,
	"conditions" jsonb DEFAULT '[]' NOT NULL,
	"payload_schemas" jsonb NOT NULL,
	"sample_payload" jsonb,
	"enabled" boolean DEFAULT true NOT NULL,
	"schedule_cron" text,
	"schedule_tz" text,
	"misfire_policy" text,
	"overlap_policy" text,
	"next_fire_at" timestamp with time zone,
	"schedule_generation" integer,
	"endpoint_id" text,
	"secret_ciphertext" text,
	"secret_revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "project_subscriptions_event_types_check" CHECK (cardinality("event_types") > 0)
);
--> statement-breakpoint
CREATE TABLE "project_task_card_counters" (
	"project_id" text PRIMARY KEY,
	"seq" bigint DEFAULT 0 NOT NULL,
	"journal_floor_seq" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_wake_bots" (
	"project_id" text,
	"entity_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_wake_bots_pkey" PRIMARY KEY("project_id","entity_id")
);
--> statement-breakpoint
CREATE TABLE "project_webhook_destinations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"auth_header_name" text,
	"auth_header_value_encrypted" text,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "project_webhook_destinations_revision_check" CHECK ("revision" > 0),
	CONSTRAINT "project_webhook_destinations_auth_pair_check" CHECK (("auth_header_name" IS NULL) = ("auth_header_value_encrypted" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "project_webhook_reconciles" (
	"project_id" text PRIMARY KEY,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"retry_last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_webhook_reconciles_retry_check" CHECK ("retry_attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "project_webhook_registrations" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"repo_url" text NOT NULL,
	"provider" text NOT NULL,
	"purpose" text DEFAULT 'register' NOT NULL,
	"expected_webhook_id" text,
	"webhook_id" text,
	"state" text NOT NULL,
	"provider_dispatch_started_at" timestamp with time zone,
	"provider_dispatch_lease_until" timestamp with time zone,
	"target_events_version" integer,
	"failed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_webhook_registrations_state_check" CHECK ("state" IN ('creating', 'ready', 'failed', 'unknown', 'retired')),
	CONSTRAINT "project_webhook_registrations_provider_check" CHECK ("provider" IN ('github', 'gitlab')),
	CONSTRAINT "project_webhook_registrations_purpose_check" CHECK ("purpose" IN ('register', 'update'))
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" text PRIMARY KEY,
	"slug" text NOT NULL,
	"account_id" text NOT NULL,
	"repo_url" text,
	"default_branch" text,
	"branch_name_template" text,
	"git_provider" text,
	"forge_repo_id" text,
	"forge_automation" jsonb,
	"forge_automation_epoch" text DEFAULT gen_random_uuid() NOT NULL,
	"git_token_login" text,
	"git_token_email" text,
	"description" text,
	"manager_role_id" text,
	"webhook_secret_ciphertext" text,
	"webhook_id" text,
	"webhook_cutover_integration_id" text,
	"webhook_events_version" integer DEFAULT 0 NOT NULL,
	"webhook_integration_id" text,
	"webhook_replacement_pending_at" timestamp with time zone,
	"webhook_bot_denied" jsonb,
	"webhook_setup_failure" jsonb,
	"nudge_on_merge_conflict" boolean DEFAULT true NOT NULL,
	"auto_resume_on_quota" boolean DEFAULT true NOT NULL,
	"memory_enabled" boolean DEFAULT true NOT NULL,
	"memory_embedding_search" boolean DEFAULT false NOT NULL,
	"cleanup_command" text,
	"task_data_retention_days" integer DEFAULT 30,
	"conversation_retention_override_days" integer,
	"memory_settings" jsonb,
	"harness_settings" jsonb,
	"flags" jsonb,
	"canvas_deletion_started_at" timestamp with time zone,
	"poll_guardrail_settings" jsonb DEFAULT '{"version":1,"revision":0,"mode":"nudge_then_interrupt","audienceMask":63,"windowMs":60000,"nudgeThreshold":6,"interruptThreshold":8,"interruptDelayMs":500}' NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"validator_max_todos" integer DEFAULT 2 NOT NULL,
	"pre_push_hook_timeout_seconds" integer DEFAULT 600 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "projects_account_id_uidx" UNIQUE("account_id","id"),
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
        AND ("poll_guardrail_settings" ->> 'interruptDelayMs')::integer < ("poll_guardrail_settings" ->> 'windowMs')::integer),
	CONSTRAINT "projects_pre_push_hook_timeout_check" CHECK ("pre_push_hook_timeout_seconds" BETWEEN 60 AND 7200)
);
--> statement-breakpoint
CREATE TABLE "provider_event_receipts" (
	"id" text PRIMARY KEY,
	"repair_retry_attempts" integer DEFAULT 0 NOT NULL,
	"repair_retry_first_failed_at" timestamp with time zone,
	"repair_retry_not_before" timestamp with time zone,
	"repair_retry_gave_up_at" timestamp with time zone,
	"repair_retry_last_error" text,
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
	"repair_due_at" timestamp with time zone,
	"repair_claim_token" text,
	"repair_claim_until" timestamp with time zone,
	CONSTRAINT "provider_event_receipts_project_provider_delivery_uidx" UNIQUE("project_id","provider","delivery_id"),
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
CREATE TABLE "provider_scopes" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"provider" "integration_provider" NOT NULL,
	"external_scope_id" text NOT NULL,
	"display_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provider_scopes_account_provider_external_uidx" UNIQUE("account_id","provider","external_scope_id"),
	CONSTRAINT "provider_scopes_account_id_uidx" UNIQUE("account_id","id"),
	CONSTRAINT "provider_scopes_external_scope_id_check" CHECK (length("external_scope_id") > 0)
);
--> statement-breakpoint
CREATE TABLE "replica_publication_recoveries" (
	"id" text PRIMARY KEY,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deadline" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "result_attempt_member_approvals" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"result_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"parent_task_id" text NOT NULL,
	"actor_user_id" text NOT NULL,
	"command_id" text NOT NULL,
	"request_hash" char(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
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
CREATE TABLE "result_attempts" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"result_id" text NOT NULL,
	"cycle" integer NOT NULL,
	"attempt_number" integer NOT NULL,
	"coordinator_agent_id" integer,
	"command_id" text NOT NULL,
	"summary" text NOT NULL,
	"request_hash" char(64) NOT NULL,
	"validation_required" boolean NOT NULL,
	"answered_review_id" text,
	"goalie_review_consumed_notice_id" text,
	"state" text DEFAULT 'submitted' NOT NULL,
	"validation_standing" text,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "result_attempts_result_number_uidx" UNIQUE("result_id","attempt_number"),
	CONSTRAINT "result_attempts_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "result_attempts_result_id_uidx" UNIQUE("result_id","id"),
	CONSTRAINT "result_attempts_project_task_result_id_uidx" UNIQUE("project_id","task_id","result_id","id"),
	CONSTRAINT "result_attempts_project_task_result_cycle_id_uidx" UNIQUE("project_id","task_id","result_id","cycle","id"),
	CONSTRAINT "result_attempts_task_cycle_command_uidx" UNIQUE("task_id","cycle","command_id"),
	CONSTRAINT "result_attempts_cycle_check" CHECK ("cycle" >= 1),
	CONSTRAINT "result_attempts_number_check" CHECK ("attempt_number" >= 1),
	CONSTRAINT "result_attempts_validation_standing_check" CHECK ("validation_standing" IS NULL OR "validation_standing" IN ('unavailable', 'running', 'failed')),
	CONSTRAINT "result_attempts_state_check" CHECK ("state" IN ('submitted', 'accepted', 'changes_requested', 'invalidated', 'cancelled')),
	CONSTRAINT "result_attempts_summary_check" CHECK (length(btrim("summary")) > 0)
);
--> statement-breakpoint
CREATE TABLE "result_input_invalidation_intents" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"document_id" text,
	"task_id" text,
	"source" text NOT NULL,
	"revision_id" text,
	"observation_id" text,
	"binding_id" text,
	"receipt_id" text,
	"excluded_attempt_id" text,
	"dedupe_key" text NOT NULL CONSTRAINT "result_input_invalidation_intents_dedupe_key_uidx" UNIQUE,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"task_cursor" text,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	CONSTRAINT "result_input_invalidation_intents_source_check" CHECK (("source" = 'document_revision'
          AND "document_id" IS NOT NULL AND "revision_id" IS NOT NULL)
        OR ("source" = 'provider_observation'
          AND "document_id" IS NOT NULL AND "binding_id" IS NOT NULL)
        OR ("source" = 'action_receipt'
          AND "task_id" IS NOT NULL AND "receipt_id" IS NOT NULL))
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
	"base_document_revision_id" text,
	"document_proposal_id" text,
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
	CONSTRAINT "result_items_type_check" CHECK ("registered_type" IN ('repository_snapshot', 'goal_child_snapshot', 'document_revision', 'document_proposal', 'provider_observation', 'artifact', 'task', 'related_result', 'action_receipt')),
	CONSTRAINT "result_items_role_check" CHECK ("role" IN ('primary', 'supporting', 'context', 'receipt')),
	CONSTRAINT "result_items_exactly_one_source_check" CHECK (("snapshot_source_task_id" IS NOT NULL)::int
        + ("document_revision_id" IS NOT NULL)::int
        + ("document_proposal_id" IS NOT NULL)::int
        + ("provider_observation_id" IS NOT NULL)::int
        + ("artifact_id" IS NOT NULL)::int
        + ("direct_task_id" IS NOT NULL)::int
        + ("accepted_result_id" IS NOT NULL)::int
        + ("action_receipt_id" IS NOT NULL)::int = 1
        OR ("registered_type" IN ('document_revision', 'document_proposal', 'provider_observation')
          AND "document_id" IS NULL AND "document_revision_id" IS NULL
          AND "document_proposal_id" IS NULL AND "provider_observation_id" IS NULL
          AND "snapshot_source_task_id" IS NULL AND "artifact_id" IS NULL
          AND "direct_task_id" IS NULL AND "accepted_result_id" IS NULL
          AND "action_receipt_id" IS NULL)),
	CONSTRAINT "result_items_source_shape_check" CHECK (("registered_type" IN ('repository_snapshot', 'goal_child_snapshot')
          AND "snapshot_source_task_id" IS NOT NULL AND "snapshot_branch" IS NOT NULL AND "snapshot_head_sha" IS NOT NULL)
        OR ("registered_type" = 'document_revision'
          AND (("document_id" IS NOT NULL AND "document_revision_id" IS NOT NULL)
            OR ("document_id" IS NULL AND "document_revision_id" IS NULL)))
        OR ("registered_type" = 'document_proposal'
          AND (("document_id" IS NOT NULL AND "document_proposal_id" IS NOT NULL)
            OR ("document_id" IS NULL AND "document_proposal_id" IS NULL)))
        OR ("registered_type" = 'provider_observation'
          AND (("document_id" IS NOT NULL AND "provider_observation_id" IS NOT NULL)
            OR ("document_id" IS NULL AND "provider_observation_id" IS NULL)))
        OR ("registered_type" = 'artifact' AND "artifact_task_id" IS NOT NULL AND "artifact_id" IS NOT NULL)
        OR ("registered_type" = 'task' AND "direct_task_id" IS NOT NULL)
        OR ("registered_type" = 'related_result' AND "accepted_result_id" IS NOT NULL AND "accepted_result_state" = 'accepted')
        OR ("registered_type" = 'action_receipt' AND "action_receipt_id" IS NOT NULL)),
	CONSTRAINT "result_items_source_auxiliary_shape_check" CHECK (("registered_type" IN ('repository_snapshot', 'goal_child_snapshot'))
          = ("snapshot_branch" IS NOT NULL OR "snapshot_head_sha" IS NOT NULL OR "snapshot_provider" IS NOT NULL
            OR "snapshot_pr_number" IS NOT NULL OR "snapshot_pr_url" IS NOT NULL
            OR "snapshot_merge_commit_sha" IS NOT NULL OR "snapshot_provider_receipt" IS NOT NULL)
        AND ("registered_type" IN ('document_revision', 'document_proposal', 'provider_observation')
          OR ("document_id" IS NULL AND "document_revision_id" IS NULL
            AND "document_proposal_id" IS NULL AND "provider_observation_id" IS NULL))
        AND ("registered_type" = 'document_revision' OR "document_revision_id" IS NULL)
        AND ("registered_type" = 'document_revision' OR "base_document_revision_id" IS NULL)
        AND ("registered_type" = 'document_proposal' OR "document_proposal_id" IS NULL)
        AND ("registered_type" = 'provider_observation' OR "provider_observation_id" IS NULL)
        AND ("registered_type" = 'artifact') = ("artifact_task_id" IS NOT NULL)),
	CONSTRAINT "result_items_accepted_result_state_check" CHECK (("accepted_result_id" IS NULL) = ("accepted_result_state" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "result_member_merge_commands" (
	"id" text PRIMARY KEY,
	"provider_dispatch_started_at" timestamp with time zone,
	"provider_dispatch_lease_until" timestamp with time zone,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"result_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"result_publication_id" text,
	"cycle" integer NOT NULL,
	"actor_user_id" text NOT NULL,
	"command_id" text NOT NULL,
	"request_hash" char(64) NOT NULL,
	"document_publication" jsonb,
	"provider" text NOT NULL,
	"pr_number" integer NOT NULL,
	"branch" text NOT NULL,
	"submitted_head_sha" text NOT NULL,
	"accepted_head_sha" text,
	"merge_sha" text,
	"state" text DEFAULT 'pending' NOT NULL,
	"claimed_at" timestamp with time zone,
	"claim_token" text,
	"claim_expires_at" timestamp with time zone,
	"provider_call_deadline_at" timestamp with time zone,
	"takeover_ready_at" timestamp with time zone,
	"provider_mutation_state" text DEFAULT 'not_started' NOT NULL,
	"provider_mutation_dispatched_at" timestamp with time zone,
	"provider_mutation_ambiguous_at" timestamp with time zone,
	"last_error_code" text,
	"last_error_message" text,
	"last_error_at" timestamp with time zone,
	"merge_race_retries" integer DEFAULT 0 NOT NULL,
	"review_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"committed_at" timestamp with time zone,
	CONSTRAINT "result_member_merge_commands_actor_command_uidx" UNIQUE("task_id","actor_user_id","command_id"),
	CONSTRAINT "result_member_merge_commands_cycle_check" CHECK ("cycle" >= 1),
	CONSTRAINT "result_member_merge_commands_pr_check" CHECK ("pr_number" > 0),
	CONSTRAINT "result_member_merge_commands_state_check" CHECK ("state" IN ('pending', 'reconciling', 'committed', 'abandoned', 'rejected')),
	CONSTRAINT "result_member_merge_commands_claim_check" CHECK (("claim_token" IS NULL) = ("claim_expires_at" IS NULL) AND ("state" = 'pending' OR ("claim_token" IS NULL AND "provider_call_deadline_at" IS NULL AND "takeover_ready_at" IS NULL))),
	CONSTRAINT "result_member_merge_commands_provider_mutation_check" CHECK ((
        ("provider_mutation_state" = 'not_started' AND "provider_mutation_dispatched_at" IS NULL AND "provider_mutation_ambiguous_at" IS NULL)
        OR ("provider_mutation_state" = 'dispatched' AND "provider_mutation_dispatched_at" IS NOT NULL AND "provider_mutation_ambiguous_at" IS NULL)
        OR ("provider_mutation_state" = 'ambiguous' AND "provider_mutation_dispatched_at" IS NOT NULL AND "provider_mutation_ambiguous_at" IS NOT NULL)
      )),
	CONSTRAINT "result_member_merge_commands_completion_check" CHECK (("state" = 'committed') = ("review_id" IS NOT NULL AND "committed_at" IS NOT NULL AND "accepted_head_sha" IS NOT NULL AND "merge_sha" IS NOT NULL))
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
	"deleted_goalie_agent_id" integer,
	"ingress" text NOT NULL,
	"action_event_id" text,
	"provider_observation_id" text,
	"provider_event_receipt_id" text,
	"provider_event_kind" text,
	"result_publication_id" text,
	"feedback" text,
	"owning_goal_task_id" text,
	"parent_acceptance" jsonb,
	"accepted_head_sha" text,
	"goal_merge_sha" text,
	"command_id" text NOT NULL,
	"request_hash" char(64) NOT NULL,
	"action_revision" integer NOT NULL,
	"document_publication" jsonb,
	"state" text DEFAULT 'committed' NOT NULL,
	"abandonment_code" text,
	"abandoned_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "result_reviews_decision_check" CHECK ("decision" IN ('accept', 'changes_requested', 'member_completion', 'member_override', 'provider_merge', 'provider_close')),
	CONSTRAINT "result_reviews_abandonment_check" CHECK (("state" = 'abandoned') = ("abandonment_code" IS NOT NULL AND "abandoned_at" IS NOT NULL)),
	CONSTRAINT "result_reviews_action_revision_check" CHECK ("action_revision" >= 1),
	CONSTRAINT "result_reviews_state_check" CHECK ("state" IN ('pending', 'committed', 'abandoned')),
	CONSTRAINT "result_reviews_state_shape_check" CHECK ((
        "state" IN ('pending', 'abandoned')
        AND "accepted_head_sha" IS NULL
        AND "goal_merge_sha" IS NULL
      ) OR (
        "state" = 'committed'
        AND (
          "decision" <> 'accept'
          OR "owning_goal_task_id" IS NULL
          OR ("accepted_head_sha" IS NOT NULL AND "goal_merge_sha" IS NOT NULL)
        )
      )),
	CONSTRAINT "result_reviews_exact_actor_check" CHECK (num_nonnulls("goalie_agent_id", "deleted_goalie_agent_id") <= 1 AND ((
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
      ))),
	CONSTRAINT "result_reviews_provider_receipt_binding_check" CHECK (("provider_event_receipt_id" IS NULL) = ("provider_event_kind" IS NULL)
        AND ("provider_event_receipt_id" IS NULL) = ("result_publication_id" IS NULL)
        AND ("provider_event_receipt_id" IS NULL OR (
          "item_id" IS NOT NULL
        ))),
	CONSTRAINT "result_reviews_provider_event_decision_check" CHECK ("provider_event_receipt_id" IS NULL OR (
        ("decision" = 'provider_merge' AND "provider_event_kind" = 'pull_request_merged')
        OR ("decision" = 'provider_close' AND "provider_event_kind" = 'pull_request_closed')
      ))
);
--> statement-breakpoint
CREATE TABLE "result_validation_links" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"result_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"validation_id" text NOT NULL CONSTRAINT "result_validation_links_validation_uidx" UNIQUE,
	"validation_task_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "result_validation_links_attempt_validation_uidx" UNIQUE("attempt_id","validation_id")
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
	"avatar_image" text,
	"scope_project_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"search_vec" tsvector GENERATED ALWAYS AS (unc_tsvector_join(unc_tsvector_join(setweight(unc_search_vec(coalesce(name, '')), 'A'), setweight(unc_search_vec(coalesce(description, '')), 'B')), setweight(unc_search_vec(coalesce(system_prompt, '')), 'C'))) STORED
);
--> statement-breakpoint
CREATE TABLE "runtime_authority_gates" (
	"runtime_id" text PRIMARY KEY
);
--> statement-breakpoint
CREATE TABLE "runtime_launch_keys" (
	"runtime_id" text,
	"tee_key_thumbprint" text,
	"signed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runtime_launch_keys_pkey" PRIMARY KEY("runtime_id","tee_key_thumbprint")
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
CREATE TABLE "runtime_signal_rejections" (
	"runtime_id" text,
	"signal_id" text,
	"signal_type" text NOT NULL,
	"code" text NOT NULL,
	"detail" text NOT NULL,
	"agent_id" text,
	"outbox_ordinal" bigint,
	"payload_hash" text,
	"stream_epoch" text,
	"state_sequence" bigint,
	"envelope" text NOT NULL,
	"rejection_count" integer DEFAULT 1 NOT NULL,
	"first_rejected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_rejected_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runtime_signal_rejections_pkey" PRIMARY KEY("runtime_id","signal_id")
);
--> statement-breakpoint
CREATE TABLE "runtime_state_stream_cursors" (
	"runtime_id" text PRIMARY KEY,
	"epoch" text,
	"sequence" bigint DEFAULT 0 NOT NULL,
	"snapshot_sequence" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runtime_toolchains" (
	"runtime_id" text,
	"tool" text,
	"version" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runtime_toolchains_pkey" PRIMARY KEY("runtime_id","tool","version")
);
--> statement-breakpoint
CREATE TABLE "runtimes" (
	"id" text PRIMARY KEY,
	"safety_retry_attempts" integer DEFAULT 0 NOT NULL,
	"safety_retry_not_before" timestamp with time zone,
	"safety_retry_last_error" text,
	"account_id" text NOT NULL,
	"assignee_user_id" text,
	"agent_idle_timeout_seconds" integer DEFAULT 120 NOT NULL,
	"max_agents" integer,
	"name" text NOT NULL,
	"store_encrypted" boolean,
	"store_key_kid" text,
	"store_reported_at" timestamp with time zone,
	"launch_image_digest" text,
	"api_key_hash" text NOT NULL,
	"status" text NOT NULL,
	"type" text DEFAULT 'self' NOT NULL,
	"toolchains_status" text,
	"toolchains_install_run_id" text,
	"toolchains_instance_id" text,
	"toolchains_started_at" timestamp with time zone,
	"toolchains_finished_at" timestamp with time zone,
	"toolchains_error" text,
	"toolchains_error_tail" text,
	"available_adapters" jsonb DEFAULT '[]' NOT NULL,
	"connected_at" timestamp with time zone,
	"active_connection_id" text,
	"active_connection_seq" bigint,
	"admission_ordinal" bigint DEFAULT 0 NOT NULL,
	"active_instance_id" text,
	"draining_instance_id" text,
	"connection_lease_at" timestamp with time zone,
	"last_usage" jsonb,
	"last_usage_probe_at" timestamp with time zone,
	"events_since_last_usage_probe" integer DEFAULT 0 NOT NULL,
	"cpu_cores" integer,
	"total_ram_bytes" bigint,
	"mem_used_bytes" bigint,
	"mem_available_bytes" bigint,
	"disk_used_bytes" bigint,
	"disk_available_bytes" bigint,
	"redaction_needle_count" integer,
	"redaction_needle_bytes" integer,
	"redaction_full" boolean,
	"resources_sampled_at" timestamp with time zone,
	"capabilities" text[] DEFAULT '{}'::text[] NOT NULL,
	"safety_check_at" timestamp with time zone DEFAULT now(),
	"worktree_sweep_due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"usage_probe_due_at" timestamp with time zone,
	"usage_probe_task_id" text,
	"usage_probe_seq" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "runtimes_type_check" CHECK ("type" IN ('self', 'unc_cloud')),
	CONSTRAINT "runtimes_name_length_check" CHECK (char_length("name") BETWEEN 1 AND 64),
	CONSTRAINT "runtimes_toolchains_error_size" CHECK (octet_length("toolchains_error") <= 256 AND octet_length("toolchains_error_tail") <= 2048),
	CONSTRAINT "runtimes_max_agents_check" CHECK ("max_agents" IS NULL OR "max_agents" BETWEEN 1 AND 128),
	CONSTRAINT "runtimes_agent_idle_timeout_seconds_check" CHECK ("agent_idle_timeout_seconds" BETWEEN 30 AND 86400),
	CONSTRAINT "runtimes_launch_image_digest_check" CHECK ("launch_image_digest" ~ '^sha256:[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "scheduler_service_wakeups" (
	"runtime_id" text PRIMARY KEY,
	"retry_not_before" timestamp with time zone,
	"retry_last_error" text,
	"seq" bigint DEFAULT 0 NOT NULL,
	"due_at" timestamp with time zone,
	"claimed_seq" bigint,
	"claimed_connection_id" text,
	"claimed_connection_seq" bigint,
	"lease_token" text,
	"lease_until" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scheduler_wakeups" (
	"runtime_id" text PRIMARY KEY,
	"retry_not_before" timestamp with time zone,
	"retry_last_error" text,
	"seq" bigint DEFAULT 0 NOT NULL,
	"due_at" timestamp with time zone,
	"claimed_seq" bigint,
	"claimed_connection_id" text,
	"claimed_connection_seq" bigint,
	"lease_token" text,
	"lease_until" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"waiting_runtime_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "secrets" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"scope" text NOT NULL,
	"scope_id" text NOT NULL,
	"name" text NOT NULL,
	"kid" text NOT NULL,
	"ciphertext" text NOT NULL,
	"bind_purpose" text NOT NULL,
	"bind_target" text NOT NULL,
	"bind_label" text NOT NULL,
	"last4" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "secrets_scope_check" CHECK ("scope" IN ('account', 'project', 'runtime'))
);
--> statement-breakpoint
CREATE TABLE "session_exports" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"agent_id" integer NOT NULL,
	"requested_by" text,
	"filename" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"blob_id" uuid,
	"pending_expires_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "session_exports_state_check" CHECK ("state" IN ('pending','completed','failed','consumed','expired'))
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
CREATE TABLE "slack_breakout_intents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"offer_id" uuid NOT NULL,
	"task_id" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"provider_user_id" text NOT NULL,
	"generation" integer NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"dm_channel_id" text,
	"channel_id" uuid,
	"outbox_id" uuid,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "slack_breakout_intents_generation_check" CHECK ("generation" >= 1)
);
--> statement-breakpoint
CREATE TABLE "slack_canvas_binding_state" (
	"binding_id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"mirror_status" text NOT NULL,
	"ref_id" text,
	"title" text,
	"link_pending" boolean DEFAULT false NOT NULL,
	"next_probe_at" timestamp with time zone,
	"conversion_phase" text,
	"conversion_observation_id" text,
	"unreconciled_attempts" integer DEFAULT 0 NOT NULL,
	"content_attempts_key" text,
	"content_attempts_count" integer,
	"orphan_canvas_id" text,
	"access_grants" jsonb,
	"publish_task_id" text,
	"publish_channel_id" text,
	"publish_team_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_canvas_binding_state_generation_check" CHECK ("generation" >= 1),
	CONSTRAINT "slack_canvas_binding_state_status_check" CHECK ("mirror_status" IN ('active', 'provisioning', 'capability_unavailable', 'cleanup_unavailable', 'overflow', 'ambiguous_create', 'quarantined', 'abandoned')),
	CONSTRAINT "slack_canvas_binding_state_conversion_check" CHECK ("conversion_phase" IS NULL OR "conversion_phase" IN ('import_required', 'grant_pending', 'grant_unknown', 'editable')),
	CONSTRAINT "slack_canvas_binding_state_unreconciled_check" CHECK ("unreconciled_attempts" >= 0),
	CONSTRAINT "slack_canvas_binding_state_content_attempts_check" CHECK (("content_attempts_key" IS NULL AND "content_attempts_count" IS NULL)
        OR ("content_attempts_key" IS NOT NULL AND "content_attempts_count" >= 0)),
	CONSTRAINT "slack_canvas_binding_state_orphan_check" CHECK ("orphan_canvas_id" IS NULL OR length("orphan_canvas_id") > 0)
);
--> statement-breakpoint
CREATE TABLE "slack_canvas_publication_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"request_id" uuid NOT NULL,
	"account_id" text NOT NULL,
	"host_task_id" text NOT NULL,
	"actor_user_id" text NOT NULL,
	"document_id" text NOT NULL,
	"document_project_id" text NOT NULL,
	"document_owner_task_id" text,
	"lineage_id" text NOT NULL,
	"provider_scope_id" text NOT NULL,
	"installation" jsonb NOT NULL,
	"destination" jsonb NOT NULL,
	"principal" jsonb NOT NULL,
	"link_receipt" jsonb,
	"materialized_at" timestamp with time zone,
	"refusal_code" text,
	"applied_revision_id" text,
	"binding_id" text,
	"binding_generation" integer,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "slack_canvas_publication_documents_refusal_code_check" CHECK ("refusal_code" IS NULL OR "refusal_code" IN ('conflicting_canvas_installations', 'incompatible_canvas_binding'))
);
--> statement-breakpoint
CREATE TABLE "slack_canvas_publish_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"result_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"actor_user_id" text NOT NULL,
	"request_nonce" text NOT NULL,
	"selected_destination_task_channel_id" uuid NOT NULL,
	"snapshot" jsonb NOT NULL,
	"fingerprint" char(64) NOT NULL,
	"confirmation_copy_version" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_command_id" text,
	"consumed_actor_user_id" text,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "slack_canvas_publish_requests_consumed_check" CHECK (("consumed_at" IS NULL AND "consumed_command_id" IS NULL AND "consumed_actor_user_id" IS NULL) OR ("consumed_at" IS NOT NULL AND "consumed_command_id" IS NOT NULL AND "consumed_actor_user_id" IS NOT NULL AND "consumed_actor_user_id" = "actor_user_id"))
);
--> statement-breakpoint
CREATE TABLE "slack_channel_offers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"task_id" text NOT NULL,
	"source_channel_id" uuid NOT NULL,
	"agent_id" integer NOT NULL,
	"kind" text NOT NULL,
	"owner_user_id" text,
	"draft" text NOT NULL,
	"activity_key" text,
	"attribution" text,
	"destination_channel_ids" jsonb DEFAULT '[]' NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"outbox_id" uuid,
	"grant_id" uuid,
	"idempotency_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "slack_channel_offers_generation_check" CHECK ("generation" >= 1)
);
--> statement-breakpoint
CREATE TABLE "slack_dm_chooser_choices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"projection_id" uuid NOT NULL,
	"choice_key" text NOT NULL,
	"label" text NOT NULL,
	"position" integer NOT NULL,
	"outcome" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "slack_dm_chooser_projections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"root_delivery_id" uuid NOT NULL,
	"account_id" text NOT NULL,
	"installation_id" text NOT NULL,
	"project_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"provider_user_id" text NOT NULL,
	"generation" integer NOT NULL,
	"overflowed" boolean DEFAULT false NOT NULL,
	"create_op_id" uuid,
	"last_op_id" uuid,
	"quote_create_op_id" uuid,
	"quote_last_op_id" uuid,
	"create_marker" text,
	"create_ts" text,
	"quote_create_marker" text,
	"quote_create_ts" text,
	"quote_channel_id" text,
	"quote_thread_ts" text,
	"quote_revision" integer DEFAULT 0 NOT NULL,
	"quote_deadline" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "slack_dm_chooser_generation_check" CHECK ("generation" >= 1 AND "quote_revision" >= 0)
);
--> statement-breakpoint
CREATE TABLE "slack_dm_title_projections" (
	"task_id" text PRIMARY KEY,
	"installation_id" text NOT NULL,
	"provider_user_id" text NOT NULL,
	"placeholder" text NOT NULL,
	"settled_at" timestamp with time zone,
	"promoted" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "slack_handoff_card_renders" (
	"op_id" uuid PRIMARY KEY,
	"card_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"content" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "slack_handoff_cards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"handoff_id" text NOT NULL,
	"channel_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"generation" integer DEFAULT 0 NOT NULL,
	"message_ts" text,
	"last_attempt_id" text,
	"repair_due_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()),
	"repair_until" timestamp with time zone NOT NULL,
	CONSTRAINT "slack_handoff_cards_purpose_check" CHECK ("purpose" IN ('progress', 'terminal'))
);
--> statement-breakpoint
CREATE TABLE "slack_installation_secrets" (
	"account_integration_id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"provider" "integration_provider" DEFAULT 'slack'::"integration_provider" NOT NULL,
	"external_workspace_id" text NOT NULL,
	"external_workspace_name" text,
	"bot_token_ciphertext" text NOT NULL,
	"bot_token_fingerprint" text NOT NULL,
	"signing_secret_ciphertext" text NOT NULL,
	"bot_user_id" text NOT NULL,
	"app_id" text,
	"bot_id" text,
	"self_serve_claim_enabled" boolean NOT NULL,
	"default_project_id" text,
	"rate_limited_at" timestamp with time zone,
	"rate_limited_minute" integer,
	"last_inbound_event_at" timestamp with time zone,
	"last_inbound_event_type" text,
	"last_inbound_event_channel_id" text,
	"health_checked_at" timestamp with time zone,
	"health_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_installation_secrets_provider_check" CHECK ("provider" = 'slack')
);
--> statement-breakpoint
CREATE TABLE "slack_project_binding_settings" (
	"project_integration_id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_notifications_enabled" boolean NOT NULL,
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
CREATE TABLE "slack_result_card_projections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"task_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"channel_id" uuid NOT NULL,
	"purpose" text DEFAULT 'automatic' NOT NULL,
	"disclosure_grant_id" uuid,
	"disclosure_generation" integer,
	"generation" integer DEFAULT 1 NOT NULL,
	"queued_generation" integer DEFAULT 0 NOT NULL,
	"refresh_requested" boolean DEFAULT false NOT NULL,
	"desired_render" jsonb,
	"desired_deleted" boolean DEFAULT false NOT NULL,
	"create_op_id" uuid,
	"last_op_id" uuid,
	"message_ts" text,
	"provider_warnings" jsonb,
	"provider_observed_at" timestamp with time zone,
	"provider_observed_generation" integer,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "slack_result_card_projection_disclosure_check" CHECK (("disclosure_grant_id" IS NULL) = ("disclosure_generation" IS NULL) AND ("disclosure_generation" IS NULL OR "disclosure_generation" >= 1) AND ("purpose" <> 'disclosure' OR "disclosure_grant_id" IS NOT NULL)),
	CONSTRAINT "slack_result_card_projection_generation_check" CHECK ("generation" >= 1 AND "queued_generation" >= 0 AND "queued_generation" <= "generation")
);
--> statement-breakpoint
CREATE TABLE "slack_result_card_renders" (
	"op_id" uuid PRIMARY KEY,
	"projection_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"content" jsonb,
	"provider_warnings" jsonb,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "slack_result_card_render_generation_check" CHECK ("generation" >= 1)
);
--> statement-breakpoint
CREATE TABLE "slack_review_capabilities" (
	"id" text PRIMARY KEY,
	"projection_id" uuid,
	"token_hash" text NOT NULL,
	"account_id" text NOT NULL,
	"account_integration_id" text NOT NULL,
	"project_integration_id" text NOT NULL,
	"external_workspace_id" text NOT NULL,
	"external_user_id" text NOT NULL,
	"user_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"result_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_review_capabilities_ttl_check" CHECK ("expires_at" <= "created_at" + interval '10 minutes')
);
--> statement-breakpoint
CREATE TABLE "slack_summary_drafts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"offer_id" uuid NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "slack_unfurl_projections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"account_integration_id" text NOT NULL,
	"binding_id" text NOT NULL,
	"sharer_user_id" text NOT NULL,
	"sharer_provider_user_id" text NOT NULL,
	"channel" text NOT NULL,
	"message_ts" text NOT NULL,
	"url" text NOT NULL,
	"url_hash" text NOT NULL,
	"destination" jsonb NOT NULL,
	"entity" jsonb NOT NULL,
	"source_channel_id" uuid,
	"source_fingerprint" text,
	"lifecycle_revision" integer NOT NULL,
	"access_revision" integer NOT NULL,
	"binding_revision" integer NOT NULL,
	"desired" text NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"settled_generation" integer DEFAULT 0 NOT NULL,
	"grant_id" uuid,
	"grant_generation" integer,
	"grant_channel_id" uuid,
	"cleanup" boolean DEFAULT false NOT NULL,
	"restricted" jsonb NOT NULL,
	"rich" jsonb,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "slack_unfurl_projections_generation_check" CHECK ("generation" >= 1 AND "settled_generation" >= 0 AND "settled_generation" <= "generation"),
	CONSTRAINT "slack_unfurl_projections_tier_check" CHECK ("desired" IN ('rich','restricted') AND ("desired" <> 'rich' OR "rich" IS NOT NULL)),
	CONSTRAINT "slack_unfurl_projections_grant_check" CHECK (("grant_id" IS NULL AND "grant_generation" IS NULL AND "grant_channel_id" IS NULL) OR ("grant_id" IS NOT NULL AND "grant_generation" >= 1 AND "grant_channel_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "spawn_credential_witnesses" (
	"command_id" text PRIMARY KEY,
	"root_command_id" text NOT NULL,
	"effect_id" text NOT NULL,
	"task_id" text NOT NULL,
	"agent_id" integer NOT NULL,
	"runtime_id" text NOT NULL,
	"generation" integer NOT NULL,
	"incarnation" text NOT NULL,
	"repo_expiries" jsonb NOT NULL,
	"reissued" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"kind" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "storage_maintenance" (
	"id" text PRIMARY KEY,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_not_before" timestamp with time zone,
	"retry_last_error" text,
	CONSTRAINT "storage_maintenance_singleton_check" CHECK ("id" = 'files')
);
--> statement-breakpoint
CREATE TABLE "task_agent_pause_scopes" (
	"task_id" text,
	"pause_event_id" text NOT NULL,
	"resume_owner_id" text,
	CONSTRAINT "task_agent_pause_scopes_pkey" PRIMARY KEY("task_id","resume_owner_id")
);
--> statement-breakpoint
CREATE TABLE "task_agent_resume_owners" (
	"id" text PRIMARY KEY,
	"agent_id" integer NOT NULL,
	"task_id" text NOT NULL,
	"runtime_id" text NOT NULL,
	"mode" text NOT NULL,
	"state" text NOT NULL,
	"predecessor_execution_generation" integer NOT NULL,
	"predecessor_spawn_incarnation_id" text,
	"stop_effect_id" text,
	"stop_proven_at" timestamp with time zone,
	"stop_proof_id" text,
	"demand_at" timestamp with time zone DEFAULT now() NOT NULL,
	"demand_order_id" text NOT NULL,
	"accepted_launch" jsonb,
	"admitted_command_id" text,
	"admitted_at" timestamp with time zone,
	"successor_execution_generation" integer,
	"successor_spawn_incarnation_id" text,
	"launch_effect_id" text,
	"continue_notification_id" text NOT NULL,
	"continue_input_enqueued_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_agent_resume_owners_mode_check" CHECK ("mode" IN ('continue','rearm')),
	CONSTRAINT "task_agent_resume_owners_state_check" CHECK ("state" IN ('remembered','admitted','launching')),
	CONSTRAINT "task_agent_resume_owners_proof_pair_check" CHECK (("stop_proven_at" IS NULL) = ("stop_proof_id" IS NULL)),
	CONSTRAINT "task_agent_resume_owners_admission_check" CHECK (("state" = 'remembered' AND "admitted_at" IS NULL AND "admitted_command_id" IS NULL) OR ("state" IN ('admitted','launching') AND "admitted_at" IS NOT NULL AND "admitted_command_id" IS NOT NULL)),
	CONSTRAINT "task_agent_resume_owners_successor_check" CHECK ("state" <> 'launching' OR ("successor_execution_generation" IS NOT NULL AND "successor_spawn_incarnation_id" IS NOT NULL AND "launch_effect_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "task_bot_wakes" (
	"task_id" text,
	"entity_id" text,
	"delivery_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_bot_wakes_pkey" PRIMARY KEY("task_id","entity_id")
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
CREATE TABLE "task_channels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"task_id" text NOT NULL,
	"loop_revision_id" uuid,
	"provider" text NOT NULL,
	"kind" text NOT NULL,
	"logical_key" text NOT NULL,
	"manual" boolean DEFAULT false NOT NULL,
	"attached_by_user_id" text,
	"coordinates" jsonb NOT NULL,
	"result" boolean DEFAULT true NOT NULL,
	"recipient_agent_id" integer,
	"side" boolean DEFAULT false NOT NULL,
	"owner_user_id" text,
	"privacy" "task_channel_privacy" DEFAULT 'public'::"task_channel_privacy" NOT NULL,
	"access_revision" integer,
	"binding_revision" integer,
	"status" "task_channel_status" DEFAULT 'active'::"task_channel_status" NOT NULL,
	"root_generation" integer DEFAULT 0 NOT NULL,
	"context_consumed_seq" bigint DEFAULT 0 NOT NULL,
	"context_omitted_count" integer DEFAULT 0 NOT NULL,
	"lifecycle_seq" integer DEFAULT 0 NOT NULL,
	"status_snapshot" jsonb,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"closed_at" timestamp with time zone,
	"closed_reason" text,
	CONSTRAINT "task_channels_side_recipient_check" CHECK ("side" OR "recipient_agent_id" IS NULL),
	CONSTRAINT "task_channels_root_generation_check" CHECK ("root_generation" >= 0),
	CONSTRAINT "task_channels_lifecycle_seq_check" CHECK ("lifecycle_seq" >= 0)
);
--> statement-breakpoint
CREATE TABLE "task_child_admissions" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"parent_task_id" text,
	"child_task_id" text,
	"source_project_id" text,
	"target_project_id" text,
	"parent_task_identity" text NOT NULL,
	"child_task_identity" text NOT NULL,
	"source_project_identity" text NOT NULL,
	"target_project_identity" text NOT NULL,
	"child_number" integer NOT NULL,
	"target_label_history" jsonb NOT NULL,
	"tombstone_state" text GENERATED ALWAYS AS (CASE WHEN source_project_id IS NULL OR parent_task_id IS NULL THEN 'source_deleted' WHEN target_project_id IS NULL OR child_task_id IS NULL THEN 'target_deleted' ELSE NULL END) STORED,
	"principal_user_id" text NOT NULL,
	"admission_source" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "task_document_attachments" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"document_project_id" text NOT NULL,
	"document_id" text NOT NULL,
	"task_project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"role" text NOT NULL,
	"consumed_revision_id" text NOT NULL,
	"first_consumed_revision_id" text NOT NULL,
	"agent_access" text DEFAULT 'read' NOT NULL,
	"granted_by_user_id" text,
	"granted_by_agent_id" integer,
	"revoked_at" timestamp with time zone,
	"revoked_by_user_id" text,
	"revoked_by_agent_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_document_attachments_role_check" CHECK ("role" IN ('reference', 'dependency')),
	CONSTRAINT "task_document_attachments_agent_access_check" CHECK ("agent_access" IN ('read', 'edit')),
	CONSTRAINT "task_document_attachments_grant_actor_check" CHECK (("granted_by_user_id" IS NOT NULL)::int + ("granted_by_agent_id" IS NOT NULL)::int = 1),
	CONSTRAINT "task_document_attachments_revoke_actor_check" CHECK (("revoked_at" IS NULL AND "revoked_by_user_id" IS NULL AND "revoked_by_agent_id" IS NULL)
        OR ("revoked_at" IS NOT NULL AND (("revoked_by_user_id" IS NOT NULL)::int + ("revoked_by_agent_id" IS NOT NULL)::int = 1)))
);
--> statement-breakpoint
CREATE TABLE "task_dormant_episode_owners" (
	"task_id" text PRIMARY KEY,
	"dormant_event_id" text NOT NULL,
	"return_phase" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_dormant_episode_owners_return_phase_check" CHECK ("return_phase" IN ('execute', 'assess'))
);
--> statement-breakpoint
CREATE TABLE "task_effect_origins" (
	"task_id" text,
	"origin_key" text,
	"semantic_hash" char(64) NOT NULL,
	"mutation_hash" char(64),
	"effect_count" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_effect_origins_pkey" PRIMARY KEY("task_id","origin_key"),
	CONSTRAINT "task_effect_origins_effect_count_check" CHECK ("effect_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "task_effects" (
	"id" text PRIMARY KEY,
	"demand_at" timestamp with time zone DEFAULT now() NOT NULL,
	"demand_order_id" text,
	"capacity_waiting_since" timestamp with time zone,
	"capacity_waited_until" timestamp with time zone,
	"result_document_generation" integer,
	"result_document_execution_state" text,
	"result_document_execution_started_at" timestamp with time zone,
	"result_document_review_id" text,
	"provider_dispatch_started_at" timestamp with time zone,
	"provider_dispatch_lease_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"retry_last_error" text,
	"failure_notice" jsonb,
	"auto_start_charged_at" timestamp with time zone,
	"origin_key" text DEFAULT 'effect:' || gen_random_uuid() NOT NULL,
	"task_id" text NOT NULL,
	"effect_kind" text NOT NULL,
	"target" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delay_seconds" double precision,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"ambiguous_at" timestamp with time zone,
	"ambiguity_detail" jsonb,
	"attempt_state" text,
	"dispatched_at" timestamp with time zone,
	"dispatch_connection_seq" bigint,
	"dispatch_instance_id" text,
	"rollover_toolchains_budget" jsonb,
	"process_absent_at_seq" bigint,
	"process_absent_instance_id" text,
	"result_publish_stage" text,
	"result_publish_call_attempts" integer,
	"result_publish_push_sequence" integer DEFAULT 0 NOT NULL,
	"result_publish_call_started_at" timestamp with time zone,
	"result_publish_call_completed_at" timestamp with time zone,
	"result_publish_provider_pull_request_id" text,
	"result_publish_provider_pull_request_number" integer,
	"result_publish_provider_pull_request_url" text,
	"runtime_id" text,
	"agent_id" text,
	"execution_generation" integer,
	"spawn_incarnation_id" text,
	"turn_epoch" integer,
	"origin_cycle" integer NOT NULL,
	"payload" jsonb,
	"conversation_wake_requires_pending_input" boolean,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"result" jsonb,
	CONSTRAINT "task_effects_document_execution_check" CHECK ((
      ("result_document_generation" IS NULL OR "result_document_generation" >= 0)
      AND ("effect_kind" = 'result_document_apply' OR ("result_document_generation" IS NULL AND "result_document_execution_state" IS NULL AND "result_document_execution_started_at" IS NULL AND "result_document_review_id" IS NULL))
      AND ("result_document_execution_state" IS NULL
        OR ("result_document_execution_state" IN ('not_started', 'released') AND "result_document_execution_started_at" IS NULL)
        OR ("result_document_execution_state" IN ('started', 'settled') AND "result_document_execution_started_at" IS NOT NULL))
    )),
	CONSTRAINT "task_effects_lease_pair_check" CHECK (("lease_token" IS NULL) = ("lease_expires_at" IS NULL)),
	CONSTRAINT "task_effects_leased_token_check" CHECK ("state" <> 'leased' OR "lease_token" IS NOT NULL),
	CONSTRAINT "task_effects_runtime_owner_fences_check" CHECK ("effect_kind" NOT IN ('runtime_spawn', 'runtime_stop', 'runtime_wake', 'runtime_input') OR ("runtime_id" IS NOT NULL AND "agent_id" IS NOT NULL AND "execution_generation" IS NOT NULL)),
	CONSTRAINT "task_effects_result_publish_push_sequence_check" CHECK ("result_publish_push_sequence" >= 0),
	CONSTRAINT "task_effects_result_publish_checkpoint_check" CHECK (("effect_kind" = 'result_publish') = ("result_publish_stage" IS NOT NULL)
        AND ("effect_kind" = 'result_publish') = ("result_publish_call_attempts" IS NOT NULL)
        AND ("result_publish_stage" IS NULL OR "result_publish_stage" IN ('intent', 'push_reconciliation', 'pr_lookup', 'create_dispatched', 'ambiguous_reconciliation', 'finalize'))
        AND ("effect_kind" = 'result_publish' OR ("result_publish_call_started_at" IS NULL
          AND "result_publish_call_completed_at" IS NULL
          AND "result_publish_provider_pull_request_id" IS NULL
          AND "result_publish_provider_pull_request_number" IS NULL
          AND "result_publish_provider_pull_request_url" IS NULL))
        AND ("result_publish_call_attempts" IS NULL OR "result_publish_call_attempts" >= 0)
        AND ("result_publish_call_completed_at" IS NULL OR "result_publish_call_started_at" IS NOT NULL)
        AND (("result_publish_provider_pull_request_id" IS NULL
          AND "result_publish_provider_pull_request_number" IS NULL
          AND "result_publish_provider_pull_request_url" IS NULL)
          OR ("result_publish_provider_pull_request_id" IS NOT NULL
            AND length(btrim("result_publish_provider_pull_request_id")) > 0
            AND "result_publish_provider_pull_request_number" > 0
            AND length(btrim("result_publish_provider_pull_request_url")) > 0)))
);
--> statement-breakpoint
CREATE TABLE "task_followup_cycle_owners" (
	"task_id" text,
	"cycle" integer,
	"agent_id" integer NOT NULL,
	"execution_generation" integer NOT NULL,
	"branch_name" text NOT NULL,
	"closed_event_id" text NOT NULL,
	"reopened_event_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_followup_cycle_owners_pkey" PRIMARY KEY("task_id","cycle"),
	CONSTRAINT "task_followup_cycle_owners_cycle_check" CHECK ("cycle" > 1),
	CONSTRAINT "task_followup_cycle_owners_generation_check" CHECK ("execution_generation" >= 0)
);
--> statement-breakpoint
CREATE TABLE "task_handoffs" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"source_project_id" text,
	"target_project_id" text,
	"source_project_identity" text NOT NULL,
	"target_project_identity" text NOT NULL,
	"source_task_id" text,
	"target_task_id" text,
	"tombstone_state" text GENERATED ALWAYS AS (CASE WHEN source_project_id IS NULL OR source_task_id IS NULL THEN 'source_deleted' WHEN target_project_id IS NULL OR target_task_id IS NULL THEN 'target_deleted' ELSE NULL END) STORED,
	"source_task_identity" text NOT NULL,
	"target_task_identity" text NOT NULL,
	"source_coordinator_agent_id" integer,
	"principal_user_id" text NOT NULL,
	"principal_admission" jsonb NOT NULL,
	"caller_key" text NOT NULL,
	"origin_logical_key" text,
	"target_number" integer NOT NULL,
	"target_project_slug" text NOT NULL,
	"target_label_history" jsonb,
	"target_title" text NOT NULL,
	"queued" boolean NOT NULL,
	"progress_phase" text DEFAULT 'queued' NOT NULL,
	"notice_due_at" timestamp with time zone DEFAULT now(),
	"notice_phase" text,
	"notice_exemption" text,
	"terminal_status" text,
	"terminal_cycle" integer,
	"terminal_transition_id" text,
	"terminal_result" jsonb,
	"return_state" text,
	"pending_input_id" text,
	"delivery_attempt_id" text,
	"consumed_at" timestamp with time zone,
	"removed_at" timestamp with time zone,
	"removal_reason" text,
	"reopen_event_id" text,
	"reopen_owner_agent_id" integer,
	"return_transcript_event_id" text,
	"coordinator_exemption" text,
	"coordinator_claim_token" text,
	"coordinator_claim_until" timestamp with time zone,
	"coordinator_next_attempt_at" timestamp with time zone,
	"coordinator_attempts" integer DEFAULT 0 NOT NULL,
	"coordinator_last_error" text,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "task_handoffs_progress_check" CHECK ("progress_phase" IN ('queued', 'started')),
	CONSTRAINT "task_handoffs_return_check" CHECK ("return_state" IS NULL OR "return_state" IN ('admitted', 'enqueued', 'consumed', 'removed_before_consumption', 'exempted')),
	CONSTRAINT "task_handoffs_terminal_check" CHECK ("terminal_status" IS NULL OR "terminal_status" IN ('completed', 'cancelled', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "task_input_mailbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"task_id" text NOT NULL,
	"delivery_id" uuid NOT NULL,
	"sequence" bigserial,
	"source_channel_ids" jsonb DEFAULT '[]' NOT NULL,
	"payload" text NOT NULL,
	"sender" jsonb NOT NULL,
	"presentation" jsonb,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"drained_at" timestamp with time zone,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_not_before" timestamp with time zone,
	"retry_last_error" text,
	"retry_first_failed_at" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	CONSTRAINT "task_input_mailbox_claim_pair_check" CHECK (("claim_token" IS NULL) = ("claim_until" IS NULL)),
	CONSTRAINT "task_input_mailbox_retry_check" CHECK ("retry_attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "task_labels" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_labels_project_name_uidx" UNIQUE("project_id","name")
);
--> statement-breakpoint
CREATE TABLE "task_participants" (
	"task_id" text,
	"user_id" text,
	"role" "task_participant_role" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_participants_pkey" PRIMARY KEY("task_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "task_pause_fork_cancellations" (
	"pause_event_id" text,
	"root_attempt_id" text,
	"attempt_id" text NOT NULL,
	"task_id" text NOT NULL,
	"agent_id" integer NOT NULL,
	"wire_name" text NOT NULL,
	"reason" text DEFAULT 'cancelled: task paused' NOT NULL,
	"notification_id" text,
	"notice_enqueued_at" timestamp with time zone,
	CONSTRAINT "task_pause_fork_cancellations_pkey" PRIMARY KEY("pause_event_id","root_attempt_id"),
	CONSTRAINT "task_pause_fork_cancellations_reason_check" CHECK ("reason" = 'cancelled: task paused'),
	CONSTRAINT "task_pause_fork_cancellations_notice_pair_check" CHECK (("notification_id" IS NULL) = ("notice_enqueued_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "task_plan_cycle_claims" (
	"project_id" text NOT NULL,
	"number" integer NOT NULL,
	"task_id" text,
	"cycle" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_plan_cycle_claims_pkey" PRIMARY KEY("task_id","cycle"),
	CONSTRAINT "task_plan_cycle_claims_project_number_uidx" UNIQUE("project_id","number"),
	CONSTRAINT "task_plan_cycle_claims_number_check" CHECK ("number" >= 1),
	CONSTRAINT "task_plan_cycle_claims_cycle_check" CHECK ("cycle" >= 1)
);
--> statement-breakpoint
CREATE TABLE "task_results" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"cycle" integer NOT NULL,
	"number" integer NOT NULL,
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
	CONSTRAINT "task_results_project_task_id_cycle_uidx" UNIQUE("project_id","task_id","id","cycle"),
	CONSTRAINT "task_results_project_number_uidx" UNIQUE("project_id","number"),
	CONSTRAINT "task_results_cycle_check" CHECK ("cycle" >= 1),
	CONSTRAINT "task_results_number_check" CHECK ("number" >= 1),
	CONSTRAINT "task_results_state_check" CHECK ("state" IN ('open', 'accepted', 'cancelled')),
	CONSTRAINT "task_results_acceptance_cause_check" CHECK ("acceptance_cause" IS NULL OR "acceptance_cause" IN ('historical_success', 'provider_merge', 'automatic_acceptance', 'member_acceptance', 'member_completion', 'member_override', 'goalie_acceptance', 'parent_acceptance')),
	CONSTRAINT "task_results_acceptance_check" CHECK (("state" = 'accepted') = ("acceptance_cause" IS NOT NULL)
        AND ("state" = 'accepted') = ("accepted_at" IS NOT NULL)
        AND ("state" = 'accepted' OR ("acceptance_actor_kind" IS NULL AND "acceptance_actor_id" IS NULL))),
	CONSTRAINT "task_results_acceptance_actor_check" CHECK (("acceptance_actor_kind" IS NULL) = ("acceptance_actor_id" IS NULL)),
	CONSTRAINT "task_results_acceptance_actor_kind_check" CHECK ("acceptance_actor_kind" IS NULL OR "acceptance_actor_kind" IN ('user', 'agent')),
	CONSTRAINT "task_results_acceptance_authority_check" CHECK (CASE
        WHEN "state" <> 'accepted'
          THEN "acceptance_actor_kind" IS NULL AND "acceptance_actor_id" IS NULL
        WHEN "acceptance_cause" IN ('historical_success', 'provider_merge', 'automatic_acceptance')
          THEN "acceptance_actor_kind" IS NULL AND "acceptance_actor_id" IS NULL
        WHEN "acceptance_cause" IN ('member_acceptance', 'member_completion', 'member_override')
          THEN "acceptance_actor_kind" = 'user' AND "acceptance_actor_id" IS NOT NULL
        WHEN "acceptance_cause" IN ('goalie_acceptance', 'parent_acceptance')
          THEN "acceptance_actor_kind" = 'agent' AND "acceptance_actor_id" IS NOT NULL
        ELSE true
      END)
);
--> statement-breakpoint
CREATE TABLE "task_retention_claims" (
	"task_id" text PRIMARY KEY,
	"lease_owner_task_id" text,
	"token" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "task_states" (
	"task_id" text PRIMARY KEY,
	"lifecycle_version" integer NOT NULL,
	"cycle" integer NOT NULL,
	"phase" text NOT NULL,
	"outcome" text,
	"closure_cause" text,
	"plan_gate" text NOT NULL,
	"assess_mode" text NOT NULL,
	"paused_at" timestamp with time zone,
	"paused_by" text,
	"phase_changed_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"last_lifecycle_event_id" text NOT NULL,
	"last_lifecycle_subject_kind" text NOT NULL,
	"projection_updated_at" timestamp with time zone,
	CONSTRAINT "task_states_lifecycle_version_check" CHECK ("lifecycle_version" >= 1),
	CONSTRAINT "task_states_cycle_check" CHECK ("cycle" >= 1),
	CONSTRAINT "task_states_pause_pair_check" CHECK (("paused_at" IS NULL) = ("paused_by" IS NULL)),
	CONSTRAINT "task_states_closed_unpaused_check" CHECK ("phase" <> 'closed' OR "paused_at" IS NULL),
	CONSTRAINT "task_states_phase_outcome_check" CHECK (("phase" = 'closed') = ("outcome" IS NOT NULL)),
	CONSTRAINT "task_states_outcome_closure_cause_check" CHECK (("outcome" IS NOT NULL) = ("closure_cause" IS NOT NULL)),
	CONSTRAINT "task_states_outcome_finished_at_check" CHECK (("outcome" IS NOT NULL) = ("finished_at" IS NOT NULL)),
	CONSTRAINT "task_states_lifecycle_cursor_shape_check" CHECK ("last_lifecycle_subject_kind" = 'task')
);
--> statement-breakpoint
CREATE TABLE "task_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"project_subscription_id" uuid,
	"loop_id" uuid,
	"trigger_provider" text,
	"trigger_connection_key" text,
	"trigger_event_types" text[],
	"loop_revision_id" uuid NOT NULL,
	"purpose" "task_subscription_purpose" NOT NULL,
	"followup_row" text NOT NULL,
	"key_scope" text NOT NULL,
	"key" text NOT NULL,
	"channel_id" uuid,
	"status" "task_subscription_status" DEFAULT 'open'::"task_subscription_status" NOT NULL,
	"closed_at" timestamp with time zone,
	"closed_event_id" text,
	"closure_reason" text,
	"expires_at" timestamp with time zone,
	"hard_expires_at" timestamp with time zone,
	"ordering_group_id" uuid,
	"generation" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"acceptance" jsonb NOT NULL,
	CONSTRAINT "task_subscriptions_followup_row_check" CHECK ("followup_row" IN ('repeats', 'replies'))
);
--> statement-breakpoint
CREATE TABLE "task_wireframe_attachments" (
	"project_id" text NOT NULL,
	"task_id" text,
	"wireframe_id" text,
	"first_associated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_wireframe_attachments_pkey" PRIMARY KEY("task_id","wireframe_id")
);
--> statement-breakpoint
CREATE TABLE "tasks" (
	"id" text PRIMARY KEY,
	"review_notify_retry_attempts" integer DEFAULT 0 NOT NULL,
	"review_notify_retry_first_failed_at" timestamp with time zone,
	"review_notify_retry_not_before" timestamp with time zone,
	"review_notify_retry_gave_up_at" timestamp with time zone,
	"review_notify_retry_last_error" text,
	"quiescence_retry_attempts" integer DEFAULT 0 NOT NULL,
	"quiescence_retry_first_failed_at" timestamp with time zone,
	"quiescence_retry_not_before" timestamp with time zone,
	"quiescence_retry_gave_up_at" timestamp with time zone,
	"quiescence_retry_last_error" text,
	"condition_check_retry_attempts" integer DEFAULT 0 NOT NULL,
	"condition_check_retry_first_failed_at" timestamp with time zone,
	"condition_check_retry_not_before" timestamp with time zone,
	"condition_check_retry_gave_up_at" timestamp with time zone,
	"condition_check_retry_last_error" text,
	"task_data_retention_retry_attempts" integer DEFAULT 0 NOT NULL,
	"task_data_retention_retry_first_failed_at" timestamp with time zone,
	"task_data_retention_retry_not_before" timestamp with time zone,
	"task_data_retention_retry_gave_up_at" timestamp with time zone,
	"task_data_retention_retry_last_error" text,
	"conversation_retention_retry_attempts" integer DEFAULT 0 NOT NULL,
	"conversation_retention_retry_first_failed_at" timestamp with time zone,
	"conversation_retention_retry_not_before" timestamp with time zone,
	"conversation_retention_retry_gave_up_at" timestamp with time zone,
	"conversation_retention_retry_last_error" text,
	"slug" varchar(31) NOT NULL,
	"project_id" text NOT NULL,
	"number" integer NOT NULL,
	"creation_command_scope" text,
	"creation_command_scope_id" text,
	"creation_command_id" text,
	"creation_request_hash" char(64),
	"kind" text DEFAULT 'regular' NOT NULL,
	"auto_start_requested_at" timestamp with time zone,
	"origin" text DEFAULT 'ui' NOT NULL,
	"source" "task_source" DEFAULT 'user'::"task_source" NOT NULL,
	"loop_revision_id" uuid,
	"loop_repeat_count" integer DEFAULT 0 NOT NULL,
	"inbox_delivery_id" uuid,
	"integration_dedupe_key" text,
	"integration_origin_channel_key" text,
	"automatic_result_channel_key" text,
	"integration_provenance" jsonb,
	"code_target" jsonb,
	"code_target_remote_head_sha" text,
	"code_target_adopt_from_sha" text,
	"code_target_push_refused_at" timestamp with time zone,
	"code_target_epoch" integer DEFAULT 0 NOT NULL,
	"entity_ref_warned_at" timestamp with time zone,
	"execution_policy" jsonb NOT NULL,
	"delivery_code" text DEFAULT 'required' NOT NULL,
	"result_requirement" text DEFAULT 'required' NOT NULL,
	"workflow_id" text,
	"runtime_id" text,
	"related_task_id" text,
	"goal_task_id" text,
	"parent_task_id" text,
	"user_managed" boolean DEFAULT false NOT NULL,
	"start_point_request_sha" text,
	"replacement_source_attempt_id" text,
	"progress_pct" integer,
	"progress_note" text,
	"promoted_to_backlog_at" timestamp with time zone,
	"error_archived_at" timestamp with time zone,
	"dormant_released_at" timestamp with time zone,
	"dormancy_started_at" timestamp with time zone,
	"dormancy_blocked_reason" text,
	"red_notified_at" timestamp with time zone,
	"ci_green_notified_at" timestamp with time zone,
	"goal_milestone_notified_at" timestamp with time zone,
	"title" text NOT NULL,
	"content" text NOT NULL,
	"brief" text DEFAULT '' NOT NULL,
	"require_plan_approval" boolean DEFAULT true NOT NULL,
	"run_dev_server" boolean DEFAULT false NOT NULL,
	"validation_effort" "validation_effort" DEFAULT 'off'::"validation_effort" NOT NULL,
	"automatic_reverification_cutoff_validation_number" integer,
	"plan_validation_pass_offset" integer DEFAULT 0,
	"result_validation_pass_offset" integer DEFAULT 0,
	"goal_child_validation_effort" jsonb,
	"base_branch" text,
	"coordinator_agent_override" jsonb,
	"worker_agent_overrides" jsonb,
	"dirty" boolean DEFAULT false NOT NULL,
	"metadata" jsonb,
	"created_by" text NOT NULL,
	"events_visible_after_id" text,
	"initial_assignment_handed_off_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"card_change_seq" bigint,
	"text_seq" integer DEFAULT 0 NOT NULL,
	"label_id" text,
	"search_vec" tsvector GENERATED ALWAYS AS (unc_tsvector_join(unc_tsvector_join(setweight(unc_search_vec(coalesce(title, '')), 'A'), setweight(unc_search_vec(coalesce(brief, '')), 'B')), setweight(unc_search_vec(coalesce(content, '')), 'C'))) STORED,
	"review_notify_due_at" timestamp with time zone,
	"review_notify_claim_token" text,
	"review_notify_claim_until" timestamp with time zone,
	"quiescence_due_at" timestamp with time zone,
	"quiescence_claim_token" text,
	"quiescence_claim_until" timestamp with time zone,
	"condition_check_due_at" timestamp with time zone,
	"condition_check_claim_token" text,
	"condition_check_claim_until" timestamp with time zone,
	"task_data_retention_due_at" timestamp with time zone,
	"task_data_retention_claim_token" text,
	"task_data_retention_claim_until" timestamp with time zone,
	"conversation_retention_due_at" timestamp with time zone,
	"conversation_retention_claim_token" text,
	"conversation_retention_claim_until" timestamp with time zone,
	CONSTRAINT "tasks_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "tasks_delivery_code_check" CHECK ("delivery_code" IS NULL OR "delivery_code" IN ('required', 'not_required')),
	CONSTRAINT "tasks_result_requirement_check" CHECK ("result_requirement" IS NULL OR "result_requirement" IN ('required', 'optional')),
	CONSTRAINT "tasks_creation_command_shape_check" CHECK (num_nonnulls("creation_command_scope", "creation_command_scope_id", "creation_command_id", "creation_request_hash") IN (0, 4))
);
--> statement-breakpoint
CREATE TABLE "telemetry_heartbeat" (
	"id" text PRIMARY KEY DEFAULT 'heartbeat',
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_not_before" timestamp with time zone,
	"retry_last_error" text,
	"attempt_day" text,
	CONSTRAINT "telemetry_heartbeat_singleton_check" CHECK ("id" = 'heartbeat'),
	CONSTRAINT "telemetry_heartbeat_attempt_day_check" CHECK ("attempt_day" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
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
	"created_by_agent_id" integer,
	"kind" text NOT NULL,
	"parent_todo_id" text,
	"linked_todo_id" text,
	"child_admission_id" text,
	"target_type" text NOT NULL,
	"target_agent_id" integer,
	"target_user" text,
	"target_user_id" text,
	"choices" jsonb,
	"questions" jsonb,
	"document_access" jsonb,
	"channel_attachment" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "todos_target_shape_chk" CHECK (("target_type" = 'agent' AND "target_agent_id" IS NOT NULL AND "target_user" IS NULL)
          OR ("target_type" = 'user' AND "target_user" IS NOT NULL AND "target_agent_id" IS NULL AND "kind" = 'question')),
	CONSTRAINT "todos_todo_kind_no_parent_chk" CHECK ("kind" <> 'todo' OR "parent_todo_id" IS NULL),
	CONSTRAINT "todos_choices_scope_chk" CHECK ("choices" IS NULL OR ("kind" = 'question' AND "target_type" = 'user')),
	CONSTRAINT "todos_questions_scope_chk" CHECK ("questions" IS NULL OR ("kind" = 'question' AND "target_type" = 'user')),
	CONSTRAINT "todos_channel_attachment_scope_chk" CHECK ("channel_attachment" IS NULL OR ("kind" = 'question' AND "target_type" = 'user' AND "document_access" IS NULL)),
	CONSTRAINT "todos_document_access_scope_chk" CHECK ("document_access" IS NULL OR ("kind" = 'question' AND "target_type" = 'user'))
);
--> statement-breakpoint
CREATE TABLE "ui_membership_invalidations" (
	"membership_id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "unc_cloud_sync" (
	"id" text PRIMARY KEY DEFAULT 'sync',
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_expires_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"retry_not_before" timestamp with time zone,
	"last_attempt_at" timestamp with time zone,
	"last_error" text,
	"registration_lease_token" text,
	"registration_lease_expires_at" timestamp with time zone,
	CONSTRAINT "unc_cloud_sync_singleton_check" CHECK ("id" = 'sync')
);
--> statement-breakpoint
CREATE TABLE "uploads" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text,
	"draft_id" text,
	"uploaded_by" text,
	"filename" text NOT NULL,
	"blob_id" uuid NOT NULL,
	"size_bytes" integer NOT NULL,
	"mime_type" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"detached_at" timestamp with time zone,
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
CREATE TABLE "user_notifications" (
	"id" text PRIMARY KEY,
	"condition_check_retry_attempts" integer DEFAULT 0 NOT NULL,
	"condition_check_retry_first_failed_at" timestamp with time zone,
	"condition_check_retry_not_before" timestamp with time zone,
	"condition_check_retry_gave_up_at" timestamp with time zone,
	"condition_check_retry_last_error" text,
	"push_retry_attempts" integer DEFAULT 0 NOT NULL,
	"push_retry_first_failed_at" timestamp with time zone,
	"push_retry_not_before" timestamp with time zone,
	"push_retry_gave_up_at" timestamp with time zone,
	"push_retry_last_error" text,
	"user_id" text NOT NULL,
	"account_id" text NOT NULL,
	"task_id" text NOT NULL,
	"severity" text NOT NULL,
	"category" text NOT NULL,
	"subject_ref" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"url" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"push_due_at" timestamp with time zone,
	"push_status" text DEFAULT 'queued' NOT NULL,
	"push_attempts" integer DEFAULT 0 NOT NULL,
	"push_claim_token" text,
	"push_claimed_until" timestamp with time zone,
	"push_last_error" text,
	"pushed_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"condition_check_at" timestamp with time zone,
	"condition_check_claim_token" text,
	"condition_check_claim_until" timestamp with time zone,
	CONSTRAINT "user_notifications_attempts_check" CHECK ("push_attempts" >= 0),
	CONSTRAINT "user_notifications_lease_check" CHECK (("push_claim_token" IS NULL) = ("push_claimed_until" IS NULL)),
	CONSTRAINT "user_notifications_state_check" CHECK ("state" IN ('pending','acked','resolved')),
	CONSTRAINT "user_notifications_severity_check" CHECK ("severity" IN ('amber','green','red')),
	CONSTRAINT "user_notifications_push_status_check" CHECK ("push_status" IN ('queued','sent','suppressed','failed'))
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
	"endpoint" text NOT NULL,
	"origin" text,
	"p256dh" text NOT NULL,
	"auth_ciphertext" text NOT NULL,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "user_push_subscriptions_user_endpoint_uidx" UNIQUE("user_id","endpoint")
);
--> statement-breakpoint
CREATE TABLE "user_sidebar_folds" (
	"user_id" text,
	"project_id" text,
	"group_key" text,
	"open" boolean NOT NULL,
	CONSTRAINT "user_sidebar_folds_pkey" PRIMARY KEY("user_id","project_id","group_key")
);
--> statement-breakpoint
CREATE TABLE "user_task_seen" (
	"user_id" text,
	"task_id" text,
	"seen_seq" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_task_seen_pkey" PRIMARY KEY("user_id","task_id")
);
--> statement-breakpoint
CREATE TABLE "user_task_up_next" (
	"user_id" text,
	"project_id" text NOT NULL,
	"task_id" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_task_up_next_pkey" PRIMARY KEY("user_id","task_id")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" text PRIMARY KEY,
	"name" text NOT NULL,
	"email" text NOT NULL UNIQUE,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"git_email" text,
	"notification_prefs" jsonb DEFAULT '{"mentioned":true,"question":true,"planApproval":true,"taskReview":true,"taskErrored":true,"goalReached":true,"goalInput":true,"goalMilestone":true}' NOT NULL,
	"ui_prefs" jsonb DEFAULT '{"theme":"bw","darkMode":"system","chatVerbose":false}' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "validation_findings" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"validation_id" text NOT NULL,
	"attempt_id" text,
	"submitted_head_sha" text,
	"position" integer NOT NULL,
	"severity" text NOT NULL,
	"title" text NOT NULL,
	"detail" text,
	"path" text,
	"artifact_ids" jsonb DEFAULT '[]' NOT NULL,
	"refs" jsonb,
	"status" text,
	"closed_reason" text,
	"decision" text,
	"decision_status" text,
	"proposal" text,
	"decision_options" jsonb,
	"authorized_change" text,
	"supersedes_finding_id" text CONSTRAINT "validation_findings_supersedes_uidx" UNIQUE,
	"lineage_root_finding_id" text NOT NULL,
	"reverify_validation_id" text,
	"carried_to_task_id" text,
	"closed_at" timestamp with time zone,
	"updated_at" timestamp with time zone,
	"command_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "validation_findings_validation_position_uidx" UNIQUE("validation_id","position"),
	CONSTRAINT "validation_findings_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "validation_findings_validation_command_uidx" UNIQUE("validation_id","command_id"),
	CONSTRAINT "validation_findings_status_check" CHECK ("status" IS NULL OR "status" IN ('open', 'closed')),
	CONSTRAINT "validation_findings_closed_reason_check" CHECK ("closed_reason" IS NULL OR "closed_reason" IN ('resolved', 'superseded', 'rejected', 'budget_exhausted', 'accepted', 'cancelled')),
	CONSTRAINT "validation_findings_decision_check" CHECK ("decision" IS NULL OR "decision" IN ('fix', 'fixed', 'wont_fix', 'reject', 'answer')),
	CONSTRAINT "validation_findings_decision_status_check" CHECK ("decision_status" IS NULL OR "decision_status" IN ('none', 'suggested', 'pending', 'resolved'))
);
--> statement-breakpoint
CREATE TABLE "validation_rounds" (
	"id" text PRIMARY KEY,
	"repair_retry_attempts" integer DEFAULT 0 NOT NULL,
	"repair_retry_first_failed_at" timestamp with time zone,
	"repair_retry_not_before" timestamp with time zone,
	"repair_retry_gave_up_at" timestamp with time zone,
	"repair_retry_last_error" text,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"target_kind" text NOT NULL,
	"plan_id" text,
	"result_id" text,
	"attempt_id" text,
	"status" text DEFAULT 'running' NOT NULL,
	"settlement_reason" text,
	"notice_sent_at" timestamp with time zone,
	"cancellation_command_id" text,
	"cancellation_request_hash" char(64),
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	"repair_due_at" timestamp with time zone,
	"repair_claim_token" text,
	"repair_claim_until" timestamp with time zone,
	CONSTRAINT "validation_rounds_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "validation_rounds_target_shape_check" CHECK (("target_kind" = 'plan' AND "plan_id" IS NOT NULL AND "result_id" IS NULL AND "attempt_id" IS NULL)
        OR ("target_kind" = 'result' AND "plan_id" IS NULL AND "result_id" IS NOT NULL AND "attempt_id" IS NOT NULL)),
	CONSTRAINT "validation_rounds_status_check" CHECK ("status" IN ('running', 'settled', 'cancelled')),
	CONSTRAINT "validation_rounds_cancellation_command_shape_check" CHECK (num_nonnulls("cancellation_command_id", "cancellation_request_hash") IN (0, 2))
);
--> statement-breakpoint
CREATE TABLE "validations" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"number" integer NOT NULL,
	"task_id" text NOT NULL,
	"plan_id" text,
	"round_id" text,
	"attempt_id" text,
	"kind" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"result" text,
	"attempt" integer DEFAULT 1 NOT NULL,
	"automatic" boolean DEFAULT false NOT NULL,
	"validator_agent_id" integer,
	"validator_execution_generation" integer DEFAULT 0 NOT NULL,
	"requested_role_id" text,
	"requested_role_slug" text,
	"reserved_runtime_id" text,
	"is_reverification" boolean,
	"purpose" text,
	"unavailable_code" text,
	"unavailable_reason" text,
	"unavailable_notice_enqueued_at" timestamp with time zone,
	"command_id" text,
	"completion_command_scope_task_id" text,
	"completion_command_id" text,
	"completion_request_hash" char(64),
	"delivered_at" timestamp with time zone,
	"requester_kind" text,
	"requested_by_agent_id" integer,
	"requester_user_id" text,
	"requester_task_id" text,
	"assignment_todo_id" text,
	"commit_sha" text,
	"plan_approval_notified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "validations_task_id_uidx" UNIQUE("task_id","id"),
	CONSTRAINT "validations_project_number_uidx" UNIQUE("project_id","number"),
	CONSTRAINT "validations_number_check" CHECK ("number" >= 1),
	CONSTRAINT "validations_reserved_runtime_check" CHECK ("reserved_runtime_id" IS NULL OR ("validator_agent_id" IS NOT NULL AND "validator_execution_generation" IS NOT NULL AND "status" IN ('queued', 'running'))),
	CONSTRAINT "validations_completion_command_shape_check" CHECK (num_nonnulls("completion_command_scope_task_id", "completion_command_id", "completion_request_hash") IN (0, 3))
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
CREATE TABLE "webhook_deliveries" (
	"id" text PRIMARY KEY,
	"scope" text NOT NULL,
	"installation_id" text,
	"project_id" text,
	"delivery_id" text NOT NULL,
	"body_sha256" text NOT NULL,
	"event" text NOT NULL,
	"action" text,
	"status" text NOT NULL,
	"claim_token" text,
	"lease_until" timestamp with time zone,
	"last_error" text,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"retry_payload" jsonb,
	"retry_event" text,
	"retry_route" text,
	"retry_provider" text,
	"retry_repo_snapshot" jsonb,
	"retry_fence" jsonb,
	"redelivery_requested_at" timestamp with time zone,
	"recovery_claim_token" text,
	"recovery_claim_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "webhook_deliveries_scope_check" CHECK (("scope" = 'installation' AND "installation_id" IS NOT NULL AND "project_id" IS NULL)
        OR ("scope" = 'project' AND "project_id" IS NOT NULL AND "installation_id" IS NULL)
        OR ("scope" = 'app' AND "installation_id" IS NULL AND "project_id" IS NULL)),
	CONSTRAINT "webhook_deliveries_status_check" CHECK (("status" = 'claimed' AND "claim_token" IS NOT NULL AND "lease_until" IS NOT NULL)
        OR ("status" = 'done' AND "completed_at" IS NOT NULL)
        OR "status" = 'failed'),
	CONSTRAINT "webhook_deliveries_body_sha256_check" CHECK ("body_sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "webhook_effect_stages" (
	"effect_id" text PRIMARY KEY,
	"stage" text NOT NULL,
	"result" jsonb DEFAULT '{}' NOT NULL,
	"lease_token" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "wireframe_revisions" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"wireframe_id" text NOT NULL,
	"version" integer NOT NULL,
	"canonical_json" text NOT NULL,
	"content_hash" char(64) NOT NULL,
	"appearance_state" text NOT NULL,
	"actor_user_id" text,
	"actor_agent_id" integer,
	"acting_task_id" text,
	"base_revision_id" text,
	"rationale" text NOT NULL,
	"command_scope" text NOT NULL,
	"command_id" text NOT NULL,
	"command_request_hash" char(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wireframe_revisions_wireframe_version_uidx" UNIQUE("wireframe_id","version"),
	CONSTRAINT "wireframe_revisions_wireframe_id_uidx" UNIQUE("wireframe_id","id"),
	CONSTRAINT "wireframe_revisions_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "wireframe_revisions_command_uidx" UNIQUE("command_scope","command_id"),
	CONSTRAINT "wireframe_revisions_version_check" CHECK ("version" > 0),
	CONSTRAINT "wireframe_revisions_appearance_state_check" CHECK ("appearance_state" IN ('neutral', 'styled')),
	CONSTRAINT "wireframe_revisions_base_check" CHECK (("version" = 1 AND "base_revision_id" IS NULL) OR ("version" > 1 AND "base_revision_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "wireframes" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"seq" integer NOT NULL,
	"title" text NOT NULL,
	"current_revision_id" text NOT NULL,
	"current_version" integer NOT NULL,
	"source_task_id" text,
	"created_by_user_id" text,
	"created_by_agent_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wireframes_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "wireframes_project_seq_uidx" UNIQUE("project_id","seq"),
	CONSTRAINT "wireframes_seq_check" CHECK ("seq" > 0),
	CONSTRAINT "wireframes_current_version_check" CHECK ("current_version" > 0)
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
	"default_validator_role_id" text,
	"position" integer DEFAULT 0 NOT NULL,
	"is_goal_workflow" boolean DEFAULT false NOT NULL,
	"is_collab_workflow" boolean DEFAULT false NOT NULL,
	"is_manager_workflow" boolean DEFAULT false NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"delegation_style" text DEFAULT 'focused' NOT NULL,
	"agent_overrides" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"search_vec" tsvector GENERATED ALWAYS AS (unc_tsvector_join(setweight(unc_search_vec(coalesce(name, '')), 'A'), setweight(unc_search_vec(coalesce(description, '')), 'B'))) STORED,
	CONSTRAINT "workflows_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "workflows_goal_collab_exclusive" CHECK ((CAST("is_goal_workflow" AS integer) + CAST("is_collab_workflow" AS integer) + CAST("is_manager_workflow" AS integer)) <= 1),
	CONSTRAINT "workflows_delegation_style_check" CHECK ("delegation_style" IN ('focused', 'fan_out'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "account_integration_entities_key_uidx" ON "account_integration_entities" ("account_integration_id","kind","external_id");--> statement-breakpoint
CREATE INDEX "account_integrations_seed_slack_idx" ON "account_integrations" ("provider","id") WHERE "disabled_at" IS NULL;--> statement-breakpoint
CREATE INDEX "account_integrations_roster_scan_due_at_idx" ON "account_integrations" (greatest("roster_scan_due_at", coalesce("roster_retry_not_before", "roster_scan_due_at")),"id") WHERE "roster_scan_due_at" IS NOT NULL AND "roster_claim_token" IS NULL AND "roster_retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "account_integrations_roster_claim_until_idx" ON "account_integrations" ("roster_claim_until","id") WHERE "roster_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "account_integrations_teardown_claim_until_idx" ON "account_integrations" ("teardown_claim_until","id") WHERE "teardown_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "account_integrations_teardown_due_idx" ON "account_integrations" (greatest("teardown_next_attempt_at", coalesce("teardown_retry_not_before", "teardown_next_attempt_at")),"id") WHERE "teardown_next_attempt_at" IS NOT NULL AND "teardown_claim_token" IS NULL AND "teardown_retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "account_integrations_account_provider_external_uidx" ON "account_integrations" ("account_id","provider","external_id") WHERE "external_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "account_integrations_github_app_installation_uidx" ON "account_integrations" ("external_id") WHERE "external_id" ~ '^[1-9][0-9]{0,19}$';--> statement-breakpoint
CREATE INDEX "account_integrations_coverage_gin" ON "account_integrations" USING gin ("coverage" jsonb_path_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "account_integrations_account_alias_uidx" ON "account_integrations" ("account_id","alias") WHERE "provider" = 'mcp';--> statement-breakpoint
CREATE UNIQUE INDEX "account_keys_active_uidx" ON "account_keys" ("account_id") WHERE "status" = 'active';--> statement-breakpoint
CREATE INDEX "account_keys_account_idx" ON "account_keys" ("account_id");--> statement-breakpoint
CREATE INDEX "account_keys_reseal_due_idx" ON "account_keys" (greatest("reseal_due_at", coalesce("reseal_retry_not_before", "reseal_due_at")),"id") WHERE "reseal_due_at" IS NOT NULL AND "reseal_claim_token" IS NULL;--> statement-breakpoint
CREATE INDEX "account_keys_reseal_claim_idx" ON "account_keys" ("reseal_claim_until","id") WHERE "reseal_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "agent_rules_project_order_idx" ON "agent_rules" ("project_id","position","id");--> statement-breakpoint
CREATE INDEX "agent_rules_project_enabled_idx" ON "agent_rules" ("project_id","enabled");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_rules_source_memory_uidx" ON "agent_rules" ("source_memory_id") WHERE "source_memory_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "agents_stranded_repair_at_idx" ON "agents" (greatest("stranded_repair_at", coalesce("stranded_repair_retry_not_before", "stranded_repair_at")),"id") WHERE "stranded_repair_at" IS NOT NULL AND "stranded_repair_claim_token" IS NULL AND "stranded_repair_retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "agents_stranded_repair_claim_idx" ON "agents" ("stranded_repair_claim_until") WHERE "stranded_repair_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "agents_task_id_idx" ON "agents" ("task_id");--> statement-breakpoint
CREATE INDEX "agents_task_id_order_idx" ON "agents" ("task_id","id" NULLS FIRST);--> statement-breakpoint
CREATE INDEX "agents_task_live_idx" ON "agents" ("task_id","id") WHERE "pid" IS NOT NULL OR "state" NOT IN ('unknown', 'errored');--> statement-breakpoint
CREATE INDEX "agents_task_errored_without_retry_idx" ON "agents" ("task_id","id") WHERE "state" = 'errored' AND "retry_not_before" IS NULL;--> statement-breakpoint
CREATE INDEX "agents_task_quota_blocked_idx" ON "agents" ("task_id","retry_not_before","id") WHERE "retry_not_before" IS NOT NULL AND ("retry_reason" = 'quota_exceeded' OR "retry_reason" IS NULL);--> statement-breakpoint
CREATE INDEX "agents_runtime_process_capacity_idx" ON "agents" ("runtime_id","id") WHERE "pid" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "agents_process_unconfirmed_runtime_idx" ON "agents" ("runtime_id") WHERE "process_unconfirmed_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "agents_runtime_id_idx" ON "agents" ("runtime_id","id");--> statement-breakpoint
CREATE INDEX "agents_runtime_coordinator_idx" ON "agents" ("runtime_id","task_id") WHERE "wire_name" = 'coordinator';--> statement-breakpoint
CREATE INDEX "agents_runtime_idle_coordinator_idx" ON "agents" ("runtime_id","task_id") WHERE "wire_name" = 'coordinator' AND "dreaming_requested_at" IS NULL
        AND "state" IN ('idle', 'unknown');--> statement-breakpoint
CREATE INDEX "agents_task_long_idle_worker_idx" ON "agents" ("task_id") WHERE "wire_name" <> 'coordinator'
        AND ("state" = 'idle' OR ("state" = 'unknown' AND "pid" IS NULL AND "stop_reason" = 'idle_ttl'))
        AND "shutdown_requested_at" IS NULL AND "dreaming_requested_at" IS NULL AND "dreaming_queued_at" IS NULL;--> statement-breakpoint
CREATE INDEX "agents_runtime_abandoned_dream_idx" ON "agents" ("runtime_id","id") WHERE "dreaming_requested_at" IS NOT NULL AND "state" = 'idle' AND "pid" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "agents_runtime_idle_grace_idx" ON "agents" ("runtime_id","idle_rest_input_grace_until") WHERE "state" = 'idle' AND "pid" IS NOT NULL AND "runtime_observed_state" = 'idle'
        AND "intentional_stop_at" IS NULL AND "dreaming_requested_at" IS NULL AND "shutdown_requested_at" IS NULL
        AND "idle_rest_input_grace_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "agents_runtime_stranded_idle_obs_idx" ON "agents" ("runtime_id","runtime_observed_at") WHERE "runtime_observed_at" IS NOT NULL AND "retry_not_before" IS NULL
        AND "state" IN ('idle', 'unknown');--> statement-breakpoint
CREATE INDEX "agents_runtime_stranded_stop_idx" ON "agents" ("runtime_id","intentional_stop_at","validator_recycle_stop_confirmed_at") WHERE "pid" IS NULL AND "state" NOT IN ('unknown', 'errored')
        AND ("intentional_stop_at" IS NOT NULL OR "validator_recycle_stop_confirmed_at" IS NOT NULL);--> statement-breakpoint
CREATE INDEX "agents_runtime_idle_park_idx" ON "agents" ("runtime_id","runtime_idle_since") WHERE "state" = 'idle' AND "pid" IS NOT NULL AND "runtime_observed_state" = 'idle'
        AND "intentional_stop_at" IS NULL AND "dreaming_requested_at" IS NULL AND "shutdown_requested_at" IS NULL;--> statement-breakpoint
CREATE INDEX "agents_runtime_retry_armed_idx" ON "agents" ("runtime_id","retry_not_before") WHERE "retry_not_before" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "agents_scheduler_retry_resume_candidates_idx" ON "agents" ("id") WHERE "state" = 'errored' AND "retry_not_before" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "agents_scheduler_retry_resume_candidates_v2_idx" ON "agents" ("id") WHERE "state" IN ('errored', 'unknown') AND "retry_not_before" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "agents_idle_process_rest_candidates_idx" ON "agents" ("runtime_idle_since","id") WHERE "state" = 'idle' AND "pid" IS NOT NULL AND "runtime_idle_since" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "agents_runtime_live_capacity_idx" ON "agents" ("runtime_id","id","task_id","execution_generation","turn_incarnation_id","pid","process_unconfirmed_at") WHERE "state" IN ('idle', 'working', 'dreaming');--> statement-breakpoint
CREATE INDEX "agents_runtime_unconfirmed_process_idx" ON "agents" ("runtime_id","id") WHERE "pid" IS NOT NULL AND "state" = 'unknown';--> statement-breakpoint
CREATE INDEX "agents_runtime_validator_recycle_pending_idx" ON "agents" ("runtime_id","id") WHERE "validator_recycle_token" IS NOT NULL AND "validator_recycle_stop_confirmed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "agents_runtime_auto_resume_idx" ON "agents" ("runtime_id","id") WHERE "state" = 'unknown'
        AND "session_id" IS NOT NULL
        AND "intentional_stop_at" IS NULL
        AND "stop_reason" IS NULL
        AND "shutdown_requested_at" IS NULL
        AND "dreaming_requested_at" IS NULL
        AND NOT ("validator_recycle_stop_confirmed_at" IS NOT NULL
          AND ("last_spawn_at" IS NULL OR "last_spawn_at" <= "validator_recycle_stop_confirmed_at"))
        AND "error_type" IS DISTINCT FROM 'nudge_loop'
        AND "error_type" IS DISTINCT FROM 'execution_repo_invalidated';--> statement-breakpoint
CREATE INDEX "agents_runtime_fork_cleanup_idx" ON "agents" ("runtime_id","id") WHERE "fork_cleanup_attempt_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "agents_runtime_execution_invalidated_idx" ON "agents" ("runtime_id","id") WHERE "error_type" = 'execution_repo_invalidated';--> statement-breakpoint
CREATE INDEX "agents_execution_project_id_idx" ON "agents" ("execution_project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agents_task_wire_name_unique" ON "agents" ("task_id","wire_name");--> statement-breakpoint
CREATE INDEX "analytics_archived_agents_task_created_idx" ON "analytics_archived_agents" ("task_id","created_at");--> statement-breakpoint
CREATE INDEX "analytics_archived_documents_project_created_idx" ON "analytics_archived_documents" ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "analytics_archived_dreams_task_created_idx" ON "analytics_archived_dreams" ("task_id","created_at");--> statement-breakpoint
CREATE INDEX "analytics_archived_tasks_project_id_idx" ON "analytics_archived_tasks" ("project_id");--> statement-breakpoint
CREATE INDEX "analytics_archived_tasks_created_by_idx" ON "analytics_archived_tasks" ("created_by");--> statement-breakpoint
CREATE INDEX "artifacts_agent_id_idx" ON "artifacts" ("agent_id");--> statement-breakpoint
CREATE INDEX "artifacts_present_id_idx" ON "artifacts" ("present_id") WHERE "present_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "artifacts_ci_due_idx" ON "artifacts" (greatest("ci_next_check_at", coalesce("ci_retry_not_before", "ci_next_check_at")),"id") WHERE "ci_next_check_at" IS NOT NULL AND "ci_claim_token" IS NULL AND "ci_retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "artifacts_ci_claim_idx" ON "artifacts" ("ci_claim_until") WHERE "ci_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "artifacts_mergeability_due_idx" ON "artifacts" (greatest("mergeability_next_check_at", coalesce("mergeability_retry_not_before", "mergeability_next_check_at")),"id") WHERE "mergeability_next_check_at" IS NOT NULL AND "mergeability_claim_token" IS NULL AND "mergeability_retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "artifacts_mergeability_claim_idx" ON "artifacts" ("mergeability_claim_until") WHERE "mergeability_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "artifacts_blob_idx" ON "artifacts" ("blob_id");--> statement-breakpoint
CREATE INDEX "artifacts_task_id_idx" ON "artifacts" ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "artifacts_project_seq_uidx" ON "artifacts" ("project_id","seq") WHERE "project_id" IS NOT NULL AND "seq" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "artifacts_task_running_ci_idx" ON "artifacts" ("task_id","id") WHERE "type" = 'pr' AND jsonb_path_exists(
        "ref_data",
        '$.keyvalue() ? (((@.key like_regex "^ci_") && !(@.key like_regex "_err$") && @.value == "running") || (@.key == "merge_conflict" && @.value == "checking"))'
      );--> statement-breakpoint
CREATE INDEX "artifacts_task_code_latest_idx" ON "artifacts" ("task_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "type" IN ('commit', 'branch-pushed');--> statement-breakpoint
CREATE INDEX "artifacts_task_pr_latest_idx" ON "artifacts" ("task_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "type" = 'pr';--> statement-breakpoint
CREATE INDEX "artifacts_forge_pr_repo_head_idx" ON "artifacts" (("ref_data"->'repository'->>'forgeRepoId'),lower("ref_data"->>'headSha'),"task_id") WHERE "type" = 'pr';--> statement-breakpoint
CREATE INDEX "artifacts_forge_head_sha_idx" ON "artifacts" (lower(CASE WHEN "type" = 'pr' THEN "ref_data"->>'headSha' ELSE "ref_data"->>'sha' END),("ref_data"->'repository'->>'forgeRepoId')) WHERE "type" IN ('pr', 'branch-pushed');--> statement-breakpoint
CREATE INDEX "artifacts_pr_number_idx" ON "artifacts" ("pr_number",("ref_data"->'repository'->>'forgeRepoId')) WHERE "type" = 'pr';--> statement-breakpoint
CREATE UNIQUE INDEX "canvas_import_requests_task_canvas_uidx" ON "canvas_import_requests" ("host_task_id","canvas_id");--> statement-breakpoint
CREATE INDEX "canvas_import_requests_due_idx" ON "canvas_import_requests" ("next_attempt_at","id") WHERE "state" = 'pending';--> statement-breakpoint
CREATE INDEX "canvas_import_requests_project_idx" ON "canvas_import_requests" ("project_id");--> statement-breakpoint
CREATE INDEX "canvas_sync_requests_expiry_idx" ON "canvas_sync_requests" ("created_at","id");--> statement-breakpoint
CREATE INDEX "canvas_sync_requests_document_idx" ON "canvas_sync_requests" ("document_id","id");--> statement-breakpoint
CREATE INDEX "canvas_sync_requests_project_idx" ON "canvas_sync_requests" ("project_id");--> statement-breakpoint
CREATE INDEX "code_ownership_records_task_id_idx" ON "code_ownership_records" ("task_id");--> statement-breakpoint
CREATE INDEX "code_ownership_records_lookup_idx" ON "code_ownership_records" ("account_id","host","forge_repo_id","commit_sha");--> statement-breakpoint
CREATE INDEX "credential_accounts_user_id_idx" ON "credential_accounts" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "credential_accounts_provider_account_uidx" ON "credential_accounts" ("provider_id","account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "credential_accounts_user_provider_uidx" ON "credential_accounts" ("user_id","provider_id");--> statement-breakpoint
CREATE INDEX "credential_accounts_gitlab_instance_idx" ON "credential_accounts" ("gitlab_instance_id");--> statement-breakpoint
CREATE INDEX "diff_snapshots_task_id_idx" ON "diff_snapshots" ("task_id");--> statement-breakpoint
CREATE INDEX "diff_snapshots_agent_id_idx" ON "diff_snapshots" ("agent_id");--> statement-breakpoint
CREATE INDEX "diff_snapshots_blob_idx" ON "diff_snapshots" ("blob_id");--> statement-breakpoint
CREATE UNIQUE INDEX "diff_snapshots_live_key" ON "diff_snapshots" ("task_id","scope","agent_id") WHERE "scope" <> 'commit' AND "superseded_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "diff_snapshots_commit_key" ON "diff_snapshots" ("task_id","commit_sha") WHERE "scope" = 'commit' AND "superseded_at" IS NULL;--> statement-breakpoint
CREATE INDEX "diff_snapshots_expiry" ON "diff_snapshots" ("superseded_at");--> statement-breakpoint
CREATE INDEX "document_binding_work_expiry_idx" ON "document_binding_work" ("created_at","id");--> statement-breakpoint
CREATE INDEX "document_binding_work_due_idx" ON "document_binding_work" (coalesce("next_attempt_at", '-infinity'::timestamptz),"id") WHERE coalesce("last_error_code", '') NOT IN ('external_cause_blocked', 'external_unit_failed');--> statement-breakpoint
CREATE INDEX "document_binding_work_kind_due_idx" ON "document_binding_work" ("work_kind",coalesce("next_attempt_at", '-infinity'::timestamptz),"id") WHERE coalesce("last_error_code", '') NOT IN ('external_cause_blocked', 'external_unit_failed');--> statement-breakpoint
CREATE INDEX "document_binding_work_debounce_idx" ON "document_binding_work" (coalesce("written_at", '-infinity'::timestamptz)) WHERE coalesce("last_error_code", '') NOT IN ('external_cause_blocked', 'external_unit_failed');--> statement-breakpoint
CREATE INDEX "document_binding_work_max_wait_idx" ON "document_binding_work" (coalesce("dirty_since", '-infinity'::timestamptz)) WHERE coalesce("last_error_code", '') NOT IN ('external_cause_blocked', 'external_unit_failed');--> statement-breakpoint
CREATE INDEX "document_binding_work_lease_idx" ON "document_binding_work" ("lease_expires_at","id") WHERE "lease_token" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "document_binding_work_project_idx" ON "document_binding_work" ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "document_bindings_live_document_uidx" ON "document_bindings" ("document_id") WHERE "state" = 'live';--> statement-breakpoint
CREATE UNIQUE INDEX "document_bindings_live_entity_uidx" ON "document_bindings" ("integration_entity_id") WHERE "state" = 'live';--> statement-breakpoint
CREATE INDEX "document_bindings_pull_due_idx" ON "document_bindings" ("next_pull_at","id") WHERE "state" IN ('provisioning', 'live') AND "next_pull_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "document_bindings_pull_lease_idx" ON "document_bindings" ((CASE WHEN "state" = 'live' THEN "pull_lease_expires_at" END),"id") WHERE "pull_lease_token" IS NOT NULL AND (CASE WHEN "state" = 'live' THEN "pull_lease_expires_at" END) IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "document_bindings_owned_document_uidx" ON "document_bindings" ("document_id") WHERE "origin" = 'owned' AND "state" IN ('provisioning', 'live') AND "document_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "document_bindings_project_scope_entity_uidx" ON "document_bindings" ("project_id","provider_scope_id","integration_entity_id") WHERE "integration_entity_id" IS NOT NULL AND "state" <> 'removed';--> statement-breakpoint
CREATE UNIQUE INDEX "document_changelog_snapshot_version_uidx" ON "document_changelog" ("document_id_snapshot","document_version");--> statement-breakpoint
CREATE INDEX "document_changelog_project_document_created_idx" ON "document_changelog" ("project_id","document_seq","created_at");--> statement-breakpoint
CREATE INDEX "document_changelog_document_id_idx" ON "document_changelog" ("document_id");--> statement-breakpoint
CREATE INDEX "document_changelog_task_id_idx" ON "document_changelog" ("task_id");--> statement-breakpoint
CREATE INDEX "document_changelog_agent_id_idx" ON "document_changelog" ("agent_id");--> statement-breakpoint
CREATE INDEX "document_changelog_user_id_idx" ON "document_changelog" ("user_id");--> statement-breakpoint
CREATE INDEX "document_observations_binding_observed_idx" ON "document_observations" ("binding_id","observed_at","id");--> statement-breakpoint
CREATE INDEX "document_proposals_task_fk_idx" ON "document_proposals" ("task_project_id","task_id") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "document_proposals_created_by_agent_id_idx" ON "document_proposals" ("created_by_agent_id");--> statement-breakpoint
CREATE INDEX "document_proposals_task_cycle_idx" ON "document_proposals" ("task_id","task_cycle","created_at");--> statement-breakpoint
CREATE INDEX "document_revisions_actor_agent_id_idx" ON "document_revisions" ("actor_agent_id");--> statement-breakpoint
CREATE INDEX "document_revisions_acting_task_id_idx" ON "document_revisions" ("acting_task_id");--> statement-breakpoint
CREATE INDEX "document_revisions_project_document_idx" ON "document_revisions" ("project_id","document_id","version");--> statement-breakpoint
CREATE INDEX "document_sync_drains_expiry_idx" ON "document_sync_drains" ("created_at","document_id");--> statement-breakpoint
CREATE INDEX "document_sync_drains_due_idx" ON "document_sync_drains" (greatest("due_at", coalesce("retry_not_before", "due_at")),"document_id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "document_sync_drains_claim_until_idx" ON "document_sync_drains" ("claim_until","document_id") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "documents_created_by_agent_id_idx" ON "documents" ("created_by_agent_id");--> statement-breakpoint
CREATE INDEX "documents_updated_by_agent_id_idx" ON "documents" ("updated_by_agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "documents_project_seq_uidx" ON "documents" ("project_id","seq");--> statement-breakpoint
CREATE INDEX "documents_task_id_idx" ON "documents" ("task_id");--> statement-breakpoint
CREATE INDEX "documents_source_task_id_idx" ON "documents" ("source_task_id");--> statement-breakpoint
CREATE INDEX "documents_manager_task_id_idx" ON "documents" ("manager_task_id");--> statement-breakpoint
CREATE INDEX "documents_search_vec_idx" ON "documents" USING gin ("search_vec");--> statement-breakpoint
CREATE INDEX "documents_released_idx" ON "documents" ("retention_state","id");--> statement-breakpoint
CREATE INDEX "documents_orphaned_task_idx" ON "documents" ("retention_state","id") WHERE "placement" = 'task' AND "task_id" IS NULL AND "source_task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "email_outbox_expiry_idx" ON "email_outbox" ("created_at","id");--> statement-breakpoint
CREATE INDEX "email_outbox_due_idx" ON "email_outbox" (greatest("due_at", coalesce("retry_not_before", "due_at")),"id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "email_outbox_claim_idx" ON "email_outbox" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "email_outbox_settled_idx" ON "email_outbox" ("settled_at") WHERE "settled_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "events_agent_id_idx" ON "events" ("agent_id");--> statement-breakpoint
CREATE INDEX "events_lifecycle_subject_kind_lifecycle_task_id_previous_li_idx" ON "events" ("lifecycle_subject_kind","lifecycle_task_id","previous_lifecycle_event_id");--> statement-breakpoint
CREATE INDEX "events_lifecycle_agent_id_previous_lifecycle_event_id_idx" ON "events" ("lifecycle_agent_id","previous_lifecycle_event_id");--> statement-breakpoint
CREATE INDEX "events_followup_repair_at_idx" ON "events" (greatest("followup_repair_at", coalesce("followup_retry_not_before", "followup_repair_at")),"id") WHERE "followup_repair_at" IS NOT NULL AND "followup_repair_claim_token" IS NULL AND "followup_retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "events_followup_repair_claim_idx" ON "events" ("followup_repair_claim_until") WHERE "followup_repair_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "events_task_id_idx" ON "events" ("task_id");--> statement-breakpoint
CREATE INDEX "events_task_created_idx" ON "events" ("task_id") WHERE "event_type" = 'TaskCreated';--> statement-breakpoint
CREATE UNIQUE INDEX "events_task_id_dedupe_key_uidx" ON "events" ("task_id","dedupe_key");--> statement-breakpoint
CREATE UNIQUE INDEX "events_task_lifecycle_successor_uidx" ON "events" ("lifecycle_task_id","previous_lifecycle_event_id") WHERE "lifecycle_subject_kind" = 'task' AND "previous_lifecycle_event_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "events_agent_lifecycle_successor_uidx" ON "events" ("lifecycle_task_id","lifecycle_agent_id","previous_lifecycle_event_id") WHERE "lifecycle_subject_kind" = 'agent' AND "previous_lifecycle_event_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "events_task_lifecycle_baseline_uidx" ON "events" ("lifecycle_task_id") WHERE "lifecycle_subject_kind" = 'task' AND "previous_lifecycle_event_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "events_agent_lifecycle_baseline_uidx" ON "events" ("lifecycle_task_id","lifecycle_agent_id") WHERE "lifecycle_subject_kind" = 'agent' AND "previous_lifecycle_event_id" IS NULL;--> statement-breakpoint
CREATE INDEX "events_agent_state_changed_latest_idx" ON "events" ("agent_id","created_at" DESC NULLS LAST) WHERE "event_type" = 'AgentStateChanged';--> statement-breakpoint
CREATE INDEX "events_task_nudge_cooldown_idx" ON "events" ("task_id",("payload"->>'kind'),"id" DESC NULLS LAST) WHERE "event_type" = 'SystemInput'
        AND "payload"->>'kind' IN ('long_idle_workers_nudge', 'stale_blocker_nudge');--> statement-breakpoint
CREATE INDEX "events_mcp_tool_call_idx" ON "events" ("task_id","created_at") WHERE "event_type" = 'McpToolCall';--> statement-breakpoint
CREATE INDEX "events_mcp_tool_call_tool_idx" ON "events" (("payload"->>'tool'),"task_id") WHERE "event_type" = 'McpToolCall';--> statement-breakpoint
CREATE INDEX "events_agent_dreaming_started_idx" ON "events" ("task_id","created_at") WHERE "event_type" = 'AgentDreamingStarted';--> statement-breakpoint
CREATE INDEX "events_goal_document_proposal_staged_idx" ON "events" (("payload"->>'documentId'),("payload"->>'proposalId')) WHERE "event_type" = 'GoalDocumentProposalStaged';--> statement-breakpoint
CREATE INDEX "events_input_sent_created_at_idx" ON "events" ("created_at") WHERE "event_type" = 'InputSent';--> statement-breakpoint
CREATE INDEX "events_chat_text_vec_idx" ON "events" USING gin (unc_search_vec(coalesce("payload"->>'text', ''))) WHERE "event_type" in ('UserChat', 'AgentMessage');--> statement-breakpoint
CREATE INDEX "events_user_chat_cancelled_trigger_idx" ON "events" (("payload"->>'triggeringEventId')) WHERE "event_type" = 'UserChatCancelled';--> statement-breakpoint
CREATE INDEX "events_channel_idx" ON "events" ("channel_id");--> statement-breakpoint
CREATE INDEX "external_failure_blocked_work_expiry_idx" ON "external_failure_blocked_work" ("blocked_at","cause_id","work_kind","work_id") WHERE "task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "external_failure_blocked_work_pending_idx" ON "external_failure_blocked_work" ("unblock_pending_at") WHERE "unblock_pending_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "external_failure_blocked_work_owner_idx" ON "external_failure_blocked_work" ("work_kind","work_id");--> statement-breakpoint
CREATE INDEX "external_failure_blocked_work_task_idx" ON "external_failure_blocked_work" ("task_id") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "external_failure_blocked_work_project_idx" ON "external_failure_blocked_work" ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "external_failure_causes_key_uidx" ON "external_failure_causes" (coalesce("account_id"::text, ''),"system","scope_key","work_kind","credential_key");--> statement-breakpoint
CREATE INDEX "external_failure_causes_blocked_idx" ON "external_failure_causes" ("account_id","blocked_at") WHERE "blocked_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "external_failure_causes_project_idx" ON "external_failure_causes" ("project_id") WHERE "project_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "external_failure_causes_integration_idx" ON "external_failure_causes" ("integration_id") WHERE "integration_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "external_failure_causes_active_effect_prefix_idx" ON "external_failure_causes" ("account_id",left("work_kind", strpos("work_kind", ':'))) WHERE strpos("work_kind", ':') > 0
          AND ("first_failed_at" IS NOT NULL OR "blocked_at" IS NOT NULL OR "failure_count" > 0);--> statement-breakpoint
CREATE INDEX "external_failure_causes_credential_idx" ON "external_failure_causes" ("credential_key");--> statement-breakpoint
CREATE UNIQUE INDEX "external_identities_account_workspace_user_uidx" ON "external_identities" ("account_id","provider","external_workspace_id","external_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "external_identities_account_workspace_unc_user_uidx" ON "external_identities" ("account_id","provider","external_workspace_id","user_id");--> statement-breakpoint
CREATE INDEX "external_identities_account_user_id_idx" ON "external_identities" ("account_id","user_id");--> statement-breakpoint
CREATE INDEX "external_identity_claims_retention_idx" ON "external_identity_claims" (coalesce("consumed_at", "expires_at"));--> statement-breakpoint
CREATE UNIQUE INDEX "external_identity_claims_token_hash_uidx" ON "external_identity_claims" ("token_hash");--> statement-breakpoint
CREATE INDEX "external_identity_claims_account_external_user_idx" ON "external_identity_claims" ("account_id","provider","external_workspace_id","external_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "external_identity_claims_open_uidx" ON "external_identity_claims" ("account_integration_id","external_user_id") WHERE consumed_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "file_blobs_backend_key_uidx" ON "file_blobs" ("backend","object_key");--> statement-breakpoint
CREATE UNIQUE INDEX "file_blobs_dedupe_uidx" ON "file_blobs" ("dedupe_key") WHERE "dedupe_key" IS NOT NULL AND "state" NOT IN ('deleting', 'delete_failed');--> statement-breakpoint
CREATE INDEX "file_blobs_expiry_idx" ON "file_blobs" ("state","expires_at");--> statement-breakpoint
CREATE INDEX "file_blobs_pending_expiry_idx" ON "file_blobs" ("expires_at","id") WHERE "state" = 'pending' AND "expires_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "file_blobs_staging_expiry_idx" ON "file_blobs" ("expires_at","id") WHERE "state" = 'live' AND "kind" = 'slack-staging' AND "expires_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "file_blobs_delete_idx" ON "file_blobs" ("state","next_attempt_at");--> statement-breakpoint
CREATE INDEX "file_blobs_reference_idx" ON "file_blobs" (coalesce("reference_checked_at", '-infinity'::timestamptz),"id") WHERE "state" = 'live' AND "kind" <> 'slack-staging';--> statement-breakpoint
CREATE INDEX "finding_decisions_finding_project_fk_idx" ON "finding_decisions" ("finding_id","project_id");--> statement-breakpoint
CREATE INDEX "finding_decisions_actor_agent_id_idx" ON "finding_decisions" ("actor_agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "finding_decisions_command_uidx" ON "finding_decisions" ("command_scope_task_id","command_id") WHERE "command_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "forge_channel_comments_receipt_uidx" ON "forge_channel_comments" ("channel_id","comment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "forge_channel_comments_status_uidx" ON "forge_channel_comments" ("channel_id") WHERE "role" = 'status';--> statement-breakpoint
CREATE UNIQUE INDEX "forge_channel_comments_operation_uidx" ON "forge_channel_comments" ("outbox_op_id");--> statement-breakpoint
CREATE INDEX "forge_ci_head_states_expiry_idx" ON "forge_ci_head_states" ("created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "forge_ci_head_states_identity_idx" ON "forge_ci_head_states" ("account_id","provider","host","forge_repo_id","head_sha");--> statement-breakpoint
CREATE INDEX "forge_ci_head_states_due_idx" ON "forge_ci_head_states" (greatest("due_at", coalesce("retry_not_before", "due_at")),"id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "forge_ci_head_states_claim_idx" ON "forge_ci_head_states" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "forge_ci_head_states_parked_idx" ON "forge_ci_head_states" ("account_id","id") WHERE "runtime_unplaceable_since" IS NOT NULL AND "due_at" IS NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "forge_ci_head_states_outcome_delivery_idx" ON "forge_ci_head_states" ("outcome_delivery_id") WHERE "outcome_delivery_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "forge_identity_prompts_expiry_idx" ON "forge_identity_prompts" ("created_at","id");--> statement-breakpoint
CREATE INDEX "forge_identity_prompts_outbox_op_id_idx" ON "forge_identity_prompts" ("outbox_op_id");--> statement-breakpoint
CREATE UNIQUE INDEX "forge_identity_prompts_sender_uidx" ON "forge_identity_prompts" ("account_id","host","repo_id","target_kind","number","provider_user_id");--> statement-breakpoint
CREATE INDEX "forge_self_operations_expiry_idx" ON "forge_self_operations" ("created_at","id") WHERE "push_request_id" IS NULL AND "task_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "forge_self_operations_task_owner_idx" ON "forge_self_operations" ("task_id","kind","owner_key") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "forge_self_operations_task_repo_idx" ON "forge_self_operations" ("provider","host","repo_id","kind","target") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "forge_self_operations_push_request_id_idx" ON "forge_self_operations" ("push_request_id");--> statement-breakpoint
CREATE INDEX "forge_self_operations_match_idx" ON "forge_self_operations" ("account_id","provider","host","repo_id","kind","target");--> statement-breakpoint
CREATE INDEX "forge_tag_confirmations_task_id_idx" ON "forge_tag_confirmations" ("task_id") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "forge_tag_confirmations_inbox_idx" ON "forge_tag_confirmations" ("inbox_id") WHERE "inbox_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "forge_tag_confirmations_occurrence_uidx" ON "forge_tag_confirmations" ("account_id","occurrence_key");--> statement-breakpoint
CREATE INDEX "forge_tag_confirmations_taskless_expiry_idx" ON "forge_tag_confirmations" ("created_at","id") WHERE "task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "forge_tag_confirmations_due_idx" ON "forge_tag_confirmations" (greatest("due_at", coalesce("retry_not_before", "due_at")),"id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "forge_tag_confirmations_claim_idx" ON "forge_tag_confirmations" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "fork_spawn_attempts_dispatching_runtime_idx" ON "fork_spawn_attempts" ("runtime_id","agent_id") WHERE "state" = 'dispatching';--> statement-breakpoint
CREATE INDEX "fork_spawn_attempts_waiting_runtime_idx" ON "fork_spawn_attempts" ("runtime_id","created_at","attempt_id") WHERE "state" = 'waiting_slot';--> statement-breakpoint
CREATE INDEX "fork_spawn_attempts_runtime_demand_idx" ON "fork_spawn_attempts" ("runtime_id","demand_at",coalesce("demand_order_id", "attempt_id")) WHERE "state" IN ('waiting_slot', 'reissue_pending');--> statement-breakpoint
CREATE INDEX "fork_spawn_attempts_task_id_idx" ON "fork_spawn_attempts" ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "fork_spawn_attempts_owner_uidx" ON "fork_spawn_attempts" ("agent_id","generation","incarnation");--> statement-breakpoint
CREATE INDEX "fork_spawn_attempts_due_idx" ON "fork_spawn_attempts" (greatest("due_at", coalesce("retry_not_before", "due_at")),"attempt_id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "fork_spawn_attempts_claim_idx" ON "fork_spawn_attempts" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "git_push_requests_task_id_idx" ON "git_push_requests" ("task_id");--> statement-breakpoint
CREATE INDEX "git_push_requests_runtime_dispatching_idx" ON "git_push_requests" ("runtime_id","task_id") WHERE "state" = 'dispatching';--> statement-breakpoint
CREATE INDEX "git_push_requests_deadline_claim_idx" ON "git_push_requests" ("deadline_claim_until") WHERE "deadline_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "git_push_requests_task_active_uidx" ON "git_push_requests" ("task_id") WHERE "state" IN ('dispatching', 'awaiting_result', 'running');--> statement-breakpoint
CREATE INDEX "git_push_requests_state_deadline_idx" ON "git_push_requests" ("state","deadline_at");--> statement-breakpoint
CREATE INDEX "git_push_requests_active_deadline_idx" ON "git_push_requests" ("deadline_at","id") WHERE "state" IN ('dispatching', 'awaiting_result', 'running');--> statement-breakpoint
CREATE INDEX "git_push_requests_owner_effect_idx" ON "git_push_requests" ("owner_effect_id");--> statement-breakpoint
CREATE INDEX "github_app_install_states_account_idx" ON "github_app_install_states" ("account_id","expires_at");--> statement-breakpoint
CREATE INDEX "github_app_installation_reconciles_expiry_idx" ON "github_app_installation_reconciles" ("created_at","installation_id");--> statement-breakpoint
CREATE INDEX "github_app_installation_reconciles_due_idx" ON "github_app_installation_reconciles" (greatest("due_at", coalesce("retry_not_before", "due_at")),"installation_id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "github_app_installation_reconciles_claim_idx" ON "github_app_installation_reconciles" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "gitlab_instance_reservations_account_idx" ON "gitlab_instance_id_reservations" ("account_id");--> statement-breakpoint
CREATE INDEX "goal_child_branch_heads_coordinator_agent_id_idx" ON "goal_child_branch_heads" ("coordinator_agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "goal_document_heads_pending_document_uidx" ON "goal_document_heads" ("goal_task_id","document_id") WHERE "state" = 'pending';--> statement-breakpoint
CREATE INDEX "hard_deletion_outcomes_account_idx" ON "hard_deletion_outcomes" ("account_id");--> statement-breakpoint
CREATE INDEX "hard_deletion_requests_due_idx" ON "hard_deletion_requests" (greatest("due_at", coalesce("retry_not_before", "due_at")),"id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL;--> statement-breakpoint
CREATE INDEX "hard_deletion_requests_claim_idx" ON "hard_deletion_requests" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "hard_deletion_requests_account_idx" ON "hard_deletion_requests" ("account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "images_user_uidx" ON "images" ("user_id") WHERE "user_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "images_account_uidx" ON "images" ("account_id") WHERE "account_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "images_role_uidx" ON "images" ("role_id") WHERE "role_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "images_created_by_idx" ON "images" ("created_by");--> statement-breakpoint
CREATE INDEX "integration_action_receipt_steps_receipt_fk_idx" ON "integration_action_receipt_steps" ("project_id","receipt_id");--> statement-breakpoint
CREATE INDEX "integration_action_receipt_steps_state_idx" ON "integration_action_receipt_steps" ("state","receipt_id");--> statement-breakpoint
CREATE INDEX "integration_action_receipts_expiry_idx" ON "integration_action_receipts" ("created_at","id") WHERE "task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_action_receipts_authorizing_agent_id_idx" ON "integration_action_receipts" ("authorizing_agent_id");--> statement-breakpoint
CREATE INDEX "integration_action_receipts_acting_task_project_id_task_id_idx" ON "integration_action_receipts" ("acting_task_project_id","task_id");--> statement-breakpoint
CREATE INDEX "integration_action_receipts_task_id_idx" ON "integration_action_receipts" ("task_id") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "integration_action_receipts_access_key_uidx" ON "integration_action_receipts" ("access_key") WHERE "access_key" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "integration_action_receipts_op_key_uidx" ON "integration_action_receipts" ("op_key") WHERE "op_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_action_receipts_binding_access_idx" ON "integration_action_receipts" ("document_binding_id","access_generation","principal_kind","principal_id","access_ordinal") WHERE "access_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_change_events_expiry_idx" ON "integration_change_events" ("created_at","id");--> statement-breakpoint
CREATE INDEX "integration_change_events_pending_provider_idx" ON "integration_change_events" ("provider","id") WHERE "consumed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_channel_context_source_inbox_fk_idx" ON "integration_channel_context" ("source_inbox_id") WHERE "source_inbox_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "integration_channel_context_occurrence_uidx" ON "integration_channel_context" ("task_channel_id","occurrence_key");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_channel_context_subject_uidx" ON "integration_channel_context" ("task_channel_id","provider","connection_key","subject_key") WHERE "subject_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_channel_context_channel_seq_idx" ON "integration_channel_context" ("task_channel_id","seq");--> statement-breakpoint
CREATE INDEX "integration_channel_context_task_idx" ON "integration_channel_context" ("task_id");--> statement-breakpoint
CREATE INDEX "integration_channel_context_subject_idx" ON "integration_channel_context" ("account_id","provider","connection_key","subject_key");--> statement-breakpoint
CREATE INDEX "integration_channel_rebinds_expiry_idx" ON "integration_channel_rebinds" ("created_at","binding_id");--> statement-breakpoint
CREATE INDEX "integration_channel_rebinds_worklist_idx" ON "integration_channel_rebinds" ("updated_at","binding_id");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_delivery_attachments_index_uidx" ON "integration_delivery_attachments" ("delivery_id","index");--> statement-breakpoint
CREATE INDEX "integration_delivery_attachments_storage_key_idx" ON "integration_delivery_attachments" ("storage_key") WHERE "storage_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_delivery_failures_task_id_idx" ON "integration_delivery_failures" ("task_id");--> statement-breakpoint
CREATE INDEX "integration_delivery_failures_pending_idx" ON "integration_delivery_failures" ("created_at") WHERE "processed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_disclosure_grants_source_channel_id_idx" ON "integration_disclosure_grants" ("source_channel_id");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_disclosure_grants_identity_uidx" ON "integration_disclosure_grants" ("task_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "integration_disclosure_grants_task_idx" ON "integration_disclosure_grants" ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_inbox_occurrence_uidx" ON "integration_inbox" ("account_id","provider","connection_key","occurrence_id");--> statement-breakpoint
CREATE INDEX "integration_inbox_subject_idx" ON "integration_inbox" ("account_id","provider","connection_key","subject_key");--> statement-breakpoint
CREATE INDEX "integration_inbox_task_idx" ON "integration_inbox" ("task_id") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_taskless_expiry_idx" ON "integration_inbox" ("created_at","id") WHERE "task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_failure_owner_task_idx" ON "integration_inbox_deliveries" ("failure_owner_task_id") WHERE "failure_owner_task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_repeat_counted_task_idx" ON "integration_inbox_deliveries" ("repeat_counted_task_id") WHERE "repeat_counted_task_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "integration_inbox_deliveries_inbox_uidx" ON "integration_inbox_deliveries" ("inbox_id");--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_receipt_idx" ON "integration_inbox_deliveries" ("receipt_id") WHERE "receipt_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_decision_group_idx" ON "integration_inbox_deliveries" ("decision_group_id") WHERE "decision_group_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_decision_exhausted_idx" ON "integration_inbox_deliveries" ("id") WHERE "decision_retry_gave_up_at" IS NOT NULL AND "decision_claim_token" IS NULL AND "decision_group_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "integration_inbox_deliveries_decision_uidx" ON "integration_inbox_deliveries" ("decision_key") WHERE ("status" = 'awaiting_decision' OR "decision_reserved") AND "decision_group_id" IS NULL AND "decision_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_decision_intake_idx" ON "integration_inbox_deliveries" ("decision_intake_key","admitted_at","id") WHERE "decision_intake_key" IS NOT NULL AND "decision_sequence" IS NULL AND "status" <> 'settled';--> statement-breakpoint
CREATE UNIQUE INDEX "integration_inbox_deliveries_identity_uidx" ON "integration_inbox_deliveries" ("identity_key") WHERE "identity_hold_active" AND "identity_group_id" IS NULL AND "identity_key" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "integration_inbox_deliveries_decision_sequence_uidx" ON "integration_inbox_deliveries" (coalesce("decision_group_id", "id"),"decision_generation","decision_sequence") WHERE "decision_sequence" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_decision_due_idx" ON "integration_inbox_deliveries" (greatest("decision_due_at", coalesce("decision_retry_not_before", "decision_due_at")),"id") WHERE "decision_due_at" IS NOT NULL AND "decision_claim_token" IS NULL AND "decision_retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_decision_claim_idx" ON "integration_inbox_deliveries" ("decision_claim_until") WHERE "decision_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_identity_group_idx" ON "integration_inbox_deliveries" ("identity_group_id");--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_due_idx" ON "integration_inbox_deliveries" (greatest("due_at", coalesce("retry_not_before", "due_at")),"id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_lease_idx" ON "integration_inbox_deliveries" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_settled_idx" ON "integration_inbox_deliveries" ("settled_at") WHERE "status" = 'settled';--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_exhausted_idx" ON "integration_inbox_deliveries" ("id") WHERE "status" IN ('pending', 'held', 'awaiting_decision', 'awaiting_identity')
        AND "retry_gave_up_at" IS NOT NULL AND "decision_sequence" IS NULL
        AND "claim_token" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_exhausted_lease_idx" ON "integration_inbox_deliveries" ("claim_until","id") WHERE "status" IN ('pending', 'held', 'awaiting_decision', 'awaiting_identity')
        AND "retry_gave_up_at" IS NOT NULL AND "decision_sequence" IS NULL
        AND "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_loop_idx" ON "integration_inbox_deliveries" ("selected_loop_id","admitted_at");--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_candidates_idx" ON "integration_inbox_deliveries" USING gin ("candidates" jsonb_path_ops);--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_task_idx" ON "integration_inbox_deliveries" ("task_id") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_canonical_idx" ON "integration_inbox_deliveries" ("canonical_delivery_id");--> statement-breakpoint
CREATE INDEX "integration_loop_seed_demands_expiry_idx" ON "integration_loop_seed_demands" ("created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_loop_seed_demands_target_tx_uidx" ON "integration_loop_seed_demands" ("project_id","provider","connection_key","transaction_id");--> statement-breakpoint
CREATE INDEX "integration_oauth_tokens_mcp_refresh_due_idx" ON "integration_oauth_tokens" ("refresh_lease_until","id") WHERE "provider" = 'mcp' AND "refresh_lease_id" IS NOT NULL AND "refresh_runtime_id" IS NOT NULL AND "refresh_lease_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_outbox_compaction_idx" ON "integration_outbox" ("updated_at","id") WHERE "task_id" IS NOT NULL AND ("status" IN ('sent', 'superseded') OR "resolved_at" IS NOT NULL);--> statement-breakpoint
CREATE INDEX "integration_outbox_expiry_idx" ON "integration_outbox" ("created_at","id") WHERE "task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_outbox_user_notice_id_idx" ON "integration_outbox" ("user_notice_id");--> statement-breakpoint
CREATE INDEX "integration_outbox_disclosure_grant_id_idx" ON "integration_outbox" ("disclosure_grant_id");--> statement-breakpoint
CREATE INDEX "integration_outbox_root_claim_id_idx" ON "integration_outbox" ("root_claim_id");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_outbox_quota_cap_uidx" ON "integration_outbox" ("account_id","quota_cap_key") WHERE "quota_cap_key" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "integration_outbox_idempotency_uidx" ON "integration_outbox" ("account_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_outbox_root_generation_uidx" ON "integration_outbox" ("channel_id","root_generation") WHERE "op" = 'create_root';--> statement-breakpoint
CREATE UNIQUE INDEX "integration_outbox_pending_converge_uidx" ON "integration_outbox" ("channel_id") WHERE "lane_role" = 'converge' AND "status" = 'pending';--> statement-breakpoint
CREATE INDEX "integration_outbox_lifecycle_idx" ON "integration_outbox" ("channel_id","lifecycle_seq") WHERE "lifecycle_seq" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_outbox_forge_pending_effective_due_idx" ON "integration_outbox" (greatest("due_at", coalesce("retry_after", "due_at"))) WHERE "destination"->>'provider' IN ('github', 'gitlab') AND "status" = 'pending'
        AND "due_at" IS NOT NULL AND "claim_token" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_outbox_forge_reconcile_effective_due_idx" ON "integration_outbox" (greatest("reconcile_due_at", coalesce("reconcile_retry_after", "reconcile_due_at"))) WHERE "destination"->>'provider' IN ('github', 'gitlab') AND "status" = 'unconfirmed'
        AND "resolution" IS DISTINCT FROM 'dismissed'
        AND "reconcile_due_at" IS NOT NULL AND "reconcile_claim_token" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_outbox_due_idx" ON "integration_outbox" (greatest("due_at", "retry_after"),"id") WHERE "due_at" IS NOT NULL AND "status" = 'pending' AND "claim_token" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_outbox_reconcile_due_idx" ON "integration_outbox" (greatest("reconcile_due_at", "reconcile_retry_after"),"id") WHERE "reconcile_due_at" IS NOT NULL AND "reconcile_claim_token" IS NULL AND "status" = 'unconfirmed' AND "resolution" IS DISTINCT FROM 'dismissed';--> statement-breakpoint
CREATE INDEX "integration_outbox_claim_expiry_idx" ON "integration_outbox" ("claim_expires_at","id") WHERE "claim_expires_at" IS NOT NULL AND "status" IN ('pending', 'sending');--> statement-breakpoint
CREATE INDEX "integration_outbox_reconcile_claim_expiry_idx" ON "integration_outbox" ("reconcile_claim_expires_at","id") WHERE "reconcile_claim_expires_at" IS NOT NULL AND "status" = 'unconfirmed' AND "resolution" IS DISTINCT FROM 'dismissed';--> statement-breakpoint
CREATE INDEX "integration_outbox_task_created_idx" ON "integration_outbox" ("task_id","created_at");--> statement-breakpoint
CREATE INDEX "integration_outbox_destination_latest_idx" ON "integration_outbox" ("project_id",("destination"->>'logicalKey'),"created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "integration_outbox_channel_idx" ON "integration_outbox" ("channel_id");--> statement-breakpoint
CREATE INDEX "integration_outbox_delivery_idx" ON "integration_outbox" ("delivery_id") WHERE "delivery_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_outbox_identity_hold_idx" ON "integration_outbox" ("identity_hold_id") WHERE "identity_hold_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_outbox_dependency_idx" ON "integration_outbox" ("depends_on_op_id");--> statement-breakpoint
CREATE INDEX "integration_outbox_unresolved_idx" ON "integration_outbox" ("project_id","created_at") WHERE "status" IN ('failed', 'unconfirmed') AND "resolution" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_outbox_provider_message_idx" ON "integration_outbox" ("account_id","provider_message_id");--> statement-breakpoint
CREATE INDEX "integration_outbox_marker_idx" ON "integration_outbox" ("account_id","marker");--> statement-breakpoint
CREATE INDEX "integration_receipts_owner_task_idx" ON "integration_receipts" ("owner_task_id") WHERE "owner_task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_receipts_taskless_expiry_idx" ON "integration_receipts" ("created_at","id") WHERE "owner_task_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "integration_receipts_occurrence_uidx" ON "integration_receipts" ("account_id","provider","connection_key","occurrence_id");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_receipts_action_uidx" ON "integration_receipts" ("action_key") WHERE "action_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_status_refreshes_expiry_idx" ON "integration_status_refreshes" ("created_at","task_id");--> statement-breakpoint
CREATE INDEX "integration_status_refreshes_worklist_idx" ON "integration_status_refreshes" ("updated_at","task_id");--> statement-breakpoint
CREATE INDEX "integration_subjects_task_idx" ON "integration_subjects" ("task_id") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_subjects_taskless_expiry_idx" ON "integration_subjects" ("created_at","account_id","provider","connection_key","subject_key") WHERE "task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_subjects_canonical_idx" ON "integration_subjects" ("canonical_delivery_id");--> statement-breakpoint
CREATE INDEX "integration_user_notices_expiry_idx" ON "integration_user_notices" ("created_at","id") WHERE "source_task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_user_notices_source_task_id_idx" ON "integration_user_notices" ("source_task_id");--> statement-breakpoint
CREATE INDEX "integration_user_notices_source_channel_id_idx" ON "integration_user_notices" ("source_channel_id");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_user_notices_identity_uidx" ON "integration_user_notices" ("account_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "invitations_organization_id_idx" ON "invitations" ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "invitations_org_email_pending_uidx" ON "invitations" ("organization_id","email") WHERE "status" = 'pending';--> statement-breakpoint
CREATE INDEX "kbs_account_creations_user_created_idx" ON "kbs_account_creations" ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "mcp_config_deliveries_due_idx" ON "mcp_config_deliveries" (greatest("due_at", coalesce("retry_not_before", "due_at")),"agent_id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL;--> statement-breakpoint
CREATE INDEX "mcp_config_deliveries_claim_idx" ON "mcp_config_deliveries" ("claim_until","agent_id") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "members_organization_id_idx" ON "members" ("organization_id");--> statement-breakpoint
CREATE INDEX "members_user_id_idx" ON "members" ("user_id");--> statement-breakpoint
CREATE INDEX "memories_created_by_agent_id_idx" ON "memories" ("created_by_agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "memories_project_seq_uidx" ON "memories" ("project_id","seq");--> statement-breakpoint
CREATE INDEX "memories_project_id_idx" ON "memories" ("project_id");--> statement-breakpoint
CREATE INDEX "memories_kind_id_idx" ON "memories" ("kind_id");--> statement-breakpoint
CREATE INDEX "memories_migrated_to_rule_at_idx" ON "memories" ("migrated_to_rule_at") WHERE "migrated_to_rule_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "memories_description_vec_idx" ON "memories" USING gin ("description_vec");--> statement-breakpoint
CREATE INDEX "memory_calls_project_tool_created_idx" ON "memory_calls" ("project_id","tool","created_at","memory_seq","result_seqs");--> statement-breakpoint
CREATE INDEX "memory_calls_project_created_idx" ON "memory_calls" ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "memory_changelog_stage_id_idx" ON "memory_changelog" ("stage_id");--> statement-breakpoint
CREATE INDEX "memory_changelog_agent_id_idx" ON "memory_changelog" ("agent_id");--> statement-breakpoint
CREATE INDEX "memory_changelog_memory_id_idx" ON "memory_changelog" ("memory_id");--> statement-breakpoint
CREATE INDEX "memory_changelog_task_id_idx" ON "memory_changelog" ("task_id");--> statement-breakpoint
CREATE INDEX "memory_changelog_staged_goal_idx" ON "memory_changelog" ("staged_goal_task_id","seq");--> statement-breakpoint
CREATE INDEX "memory_chunk_neighbors_chunk_id_idx" ON "memory_chunk_neighbors" ("chunk_id");--> statement-breakpoint
CREATE INDEX "memory_chunk_neighbors_neighbor_chunk_id_idx" ON "memory_chunk_neighbors" ("neighbor_chunk_id");--> statement-breakpoint
CREATE UNIQUE INDEX "memory_chunks_memory_id_chunk_index_uidx" ON "memory_chunks" ("memory_id","chunk_index");--> statement-breakpoint
CREATE INDEX "memory_chunks_memory_id_idx" ON "memory_chunks" ("memory_id");--> statement-breakpoint
CREATE INDEX "memory_chunks_vector_ann_idx" ON "memory_chunks" USING hnsw ("vector" vector_cosine_ops);--> statement-breakpoint
CREATE INDEX "memory_chunks_text_vec_idx" ON "memory_chunks" USING gin ("text_vec");--> statement-breakpoint
CREATE UNIQUE INDEX "memory_connections_from_to_position_uidx" ON "memory_connections" ("from_memory","to_memory","position");--> statement-breakpoint
CREATE INDEX "memory_connections_from_idx" ON "memory_connections" ("from_memory");--> statement-breakpoint
CREATE INDEX "memory_connections_to_idx" ON "memory_connections" ("to_memory");--> statement-breakpoint
CREATE INDEX "memory_graph_work_due_idx" ON "memory_graph_work" (greatest("available_at", coalesce("retry_not_before", "available_at")),"project_id") WHERE "available_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "memory_graph_work_claim_idx" ON "memory_graph_work" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "memory_kinds_project_name_uidx" ON "memory_kinds" ("project_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "memory_stage_chunks_stage_index_uidx" ON "memory_stage_chunks" ("stage_id","chunk_index");--> statement-breakpoint
CREATE INDEX "memory_stage_contributions_origin_stage_id_idx" ON "memory_stage_contributions" ("origin_stage_id");--> statement-breakpoint
CREATE INDEX "memory_stage_contributions_origin_task_id_idx" ON "memory_stage_contributions" ("origin_task_id");--> statement-breakpoint
CREATE INDEX "memory_stages_base_stage_id_idx" ON "memory_stages" ("base_stage_id");--> statement-breakpoint
CREATE UNIQUE INDEX "memory_stages_active_owner_seq_uidx" ON "memory_stages" ("owner_task_id","project_id","seq") WHERE "status" IN ('pending', 'conflict');--> statement-breakpoint
CREATE INDEX "memory_stages_owner_status_idx" ON "memory_stages" ("owner_task_id","status");--> statement-breakpoint
CREATE INDEX "memory_stages_memory_idx" ON "memory_stages" ("memory_id");--> statement-breakpoint
CREATE INDEX "memory_stages_description_vec_idx" ON "memory_stages" USING gin ("description_vec");--> statement-breakpoint
CREATE INDEX "owner_notification_intents_finding_project_fk_idx" ON "owner_notification_intents" ("finding_id","project_id");--> statement-breakpoint
CREATE INDEX "owner_notification_intents_project_id_task_id_idx" ON "owner_notification_intents" ("project_id","task_id");--> statement-breakpoint
CREATE INDEX "owner_notification_intents_materialize_at_idx" ON "owner_notification_intents" (greatest("materialize_at", coalesce("materialize_retry_not_before", "materialize_at")),"id") WHERE "materialize_at" IS NOT NULL AND "materialize_claim_token" IS NULL AND "materialize_retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "owner_notification_intents_materialize_claim_idx" ON "owner_notification_intents" ("materialize_claim_until") WHERE "materialize_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "owner_notification_intents_pending_idx" ON "owner_notification_intents" ("created_at","id") WHERE "consumed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "pending_agent_inputs_target_unclaimed_idx" ON "pending_agent_inputs" ("target_agent_id","task_id") WHERE "dispatch_claimed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "pending_agent_inputs_target_lost_claim_idx" ON "pending_agent_inputs" ("target_agent_id","sent_spawn_incarnation_id","dispatch_claimed_at") WHERE "dispatch_claimed_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "pending_agent_inputs_target_created_id_idx" ON "pending_agent_inputs" ("target_agent_id","created_at","id");--> statement-breakpoint
CREATE INDEX "pending_agent_inputs_task_id_idx" ON "pending_agent_inputs" ("task_id");--> statement-breakpoint
CREATE INDEX "pending_agent_inputs_closed_orphan_candidates_idx" ON "pending_agent_inputs" ("integration_delivery_id","task_id","id") WHERE coalesce("notification_id", '') NOT LIKE 'first-start-assignment:%';--> statement-breakpoint
CREATE INDEX "pending_agent_inputs_integration_delivery_idx" ON "pending_agent_inputs" ("integration_delivery_id");--> statement-breakpoint
CREATE INDEX "pending_agent_inputs_source_child_task_id_idx" ON "pending_agent_inputs" ("source_child_task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "pending_agent_inputs_notification_uidx" ON "pending_agent_inputs" ("notification_id") WHERE "notification_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "pending_agent_inputs_delivery_attempt_uidx" ON "pending_agent_inputs" ("delivery_attempt_id") WHERE "delivery_attempt_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "pending_agent_inputs_content_hash_uidx" ON "pending_agent_inputs" ("target_agent_id","content_hash") WHERE "content_hash" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "pending_input_cancellations_expiry_idx" ON "pending_input_cancellations" ("created_at","id");--> statement-breakpoint
CREATE INDEX "pending_input_cancellations_agent_idx" ON "pending_input_cancellations" ("agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "pending_input_cancellations_delivery_attempt_uidx" ON "pending_input_cancellations" ("delivery_attempt_id");--> statement-breakpoint
CREATE INDEX "pending_input_cancellations_runtime_id_idx" ON "pending_input_cancellations" ("runtime_id");--> statement-breakpoint
CREATE INDEX "pending_input_cancellations_runtime_pending_idx" ON "pending_input_cancellations" ("runtime_id","next_attempt_at") WHERE "claim_token" IS NULL;--> statement-breakpoint
CREATE INDEX "pending_input_cancellations_runtime_lease_idx" ON "pending_input_cancellations" ("runtime_id","claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "plans_task_id_idx" ON "plans" ("task_id");--> statement-breakpoint
CREATE INDEX "plans_task_cycle_idx" ON "plans" ("task_id","cycle");--> statement-breakpoint
CREATE INDEX "plans_task_created_id_idx" ON "plans" ("task_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "plans_current_idx" ON "plans" ("task_id") WHERE "is_current";--> statement-breakpoint
CREATE INDEX "plans_content_vec_idx" ON "plans" USING gin ("content_vec");--> statement-breakpoint
CREATE INDEX "poll_guardrail_episodes_task_agent_fk_idx" ON "poll_guardrail_episodes" ("task_id","agent_id");--> statement-breakpoint
CREATE INDEX "poll_guardrail_episodes_retention_due_at_idx" ON "poll_guardrail_episodes" (greatest("retention_due_at", coalesce("retention_retry_not_before", "retention_due_at")),"id") WHERE "retention_due_at" IS NOT NULL AND "retention_claim_token" IS NULL AND "retention_retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "poll_guardrail_episodes_retention_claim_idx" ON "poll_guardrail_episodes" ("retention_claim_until") WHERE "retention_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "poll_guardrail_episodes_active_agent_uidx" ON "poll_guardrail_episodes" ("agent_id") WHERE "ended_at" IS NULL;--> statement-breakpoint
CREATE INDEX "poll_guardrail_episodes_due_idx" ON "poll_guardrail_episodes" ("interrupt_due_at") WHERE "ended_at" IS NULL AND "interrupt_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "poll_guardrail_episodes_task_audit_idx" ON "poll_guardrail_episodes" ("task_id","first_poll_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "poll_guardrail_episodes_resolved_age_idx" ON "poll_guardrail_episodes" ("ended_at") WHERE "ended_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "poll_guardrail_episodes_resolved_agent_rank_idx" ON "poll_guardrail_episodes" ("agent_id","ended_at" DESC NULLS LAST) WHERE "ended_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "pr_reconciles_expiry_idx" ON "pr_reconciles" ("created_at","id") WHERE "task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "pr_reconciles_task_id_idx" ON "pr_reconciles" ("task_id") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "pr_reconciles_due_idx" ON "pr_reconciles" (greatest("due_at", coalesce("retry_not_before", "due_at")),"id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "pr_reconciles_claim_idx" ON "pr_reconciles" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "pr_reconciles_target_uidx" ON "pr_reconciles" ("project_id","repo_id","pr_number");--> statement-breakpoint
CREATE INDEX "presented_artifact_failures_task_id_idx" ON "presented_artifact_failures" ("task_id");--> statement-breakpoint
CREATE INDEX "presented_artifact_failures_agent_id_idx" ON "presented_artifact_failures" ("agent_id");--> statement-breakpoint
CREATE INDEX "presented_artifact_failures_expiry" ON "presented_artifact_failures" ("created_at");--> statement-breakpoint
CREATE INDEX "project_command_guardrails_project_order_idx" ON "project_command_guardrails" ("project_id","position","id");--> statement-breakpoint
CREATE INDEX "project_command_guardrails_project_enabled_idx" ON "project_command_guardrails" ("project_id","enabled");--> statement-breakpoint
CREATE INDEX "project_hook_cleanups_expiry_idx" ON "project_hook_cleanups" ("created_at","id");--> statement-breakpoint
CREATE INDEX "project_hook_cleanups_deletion_retry_idx" ON "project_hook_cleanups" (coalesce("retry_not_before", '-infinity'::timestamptz)) WHERE "deletion_request_id" IS NOT NULL AND "completed_at" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "project_hook_cleanups_due_idx" ON "project_hook_cleanups" (greatest("due_at", coalesce("retry_not_before", "due_at")),"id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL;--> statement-breakpoint
CREATE INDEX "project_hook_cleanups_claim_idx" ON "project_hook_cleanups" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "project_hook_cleanups_target_uidx" ON "project_hook_cleanups" ("project_id","repo_url","hook_id");--> statement-breakpoint
CREATE INDEX "project_hook_cleanups_lease_idx" ON "project_hook_cleanups" ("account_id","project_id") WHERE "provider_dispatch_lease_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_hook_reconciles_expiry_idx" ON "project_hook_reconciles" ("created_at","project_id");--> statement-breakpoint
CREATE INDEX "project_hook_reconciles_due_idx" ON "project_hook_reconciles" (greatest("due_at", coalesce("retry_not_before", "due_at")),"project_id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "project_hook_reconciles_claim_idx" ON "project_hook_reconciles" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_integrations_seed_targets_idx" ON "project_integrations" ("account_integration_id","id") WHERE "disabled_at" IS NULL;--> statement-breakpoint
CREATE INDEX "project_integrations_teardown_claim_until_idx" ON "project_integrations" ("teardown_claim_until","id") WHERE "teardown_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_integrations_teardown_due_idx" ON "project_integrations" (greatest("teardown_next_attempt_at", coalesce("teardown_retry_not_before", "teardown_next_attempt_at")),"id") WHERE "teardown_next_attempt_at" IS NOT NULL AND "teardown_claim_token" IS NULL AND "teardown_retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "project_integrations_account_integration_project_uidx" ON "project_integrations" ("account_integration_id","project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_links_source_target_uidx" ON "project_links" ("source_project_id","target_project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_loop_revisions_number_uidx" ON "project_loop_revisions" ("loop_id","revision_number");--> statement-breakpoint
CREATE INDEX "project_loop_revisions_project_idx" ON "project_loop_revisions" ("project_id");--> statement-breakpoint
CREATE INDEX "project_loop_revisions_workflow_idx" ON "project_loop_revisions" ("workflow_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_loops_system_key_uidx" ON "project_loops" ("project_id","system_key") WHERE "system_key" IS NOT NULL AND "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "project_loops_priority_idx" ON "project_loops" ("project_id","priority","id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_members_project_user_uidx" ON "project_members" ("project_id","user_id");--> statement-breakpoint
CREATE INDEX "project_members_account_user_idx" ON "project_members" ("account_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_models_project_model_match_uidx" ON "project_models" ("project_id","model_match");--> statement-breakpoint
CREATE INDEX "project_models_project_idx" ON "project_models" ("project_id");--> statement-breakpoint
CREATE INDEX "project_quota_policy_work_due_idx" ON "project_quota_policy_work" (greatest("available_at", coalesce("retry_not_before", "available_at")),"project_id") WHERE "available_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "project_quota_policy_work_claim_idx" ON "project_quota_policy_work" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_routing_keys_project_idx" ON "project_routing_keys" ("project_id");--> statement-breakpoint
CREATE INDEX "project_subscriptions_schedule_due_idx" ON "project_subscriptions" ("next_fire_at") WHERE "provider" = 'schedule' AND "enabled" = true AND "next_fire_at" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "project_subscriptions_loop_uidx" ON "project_subscriptions" ("loop_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_subscriptions_endpoint_uidx" ON "project_subscriptions" ("endpoint_id") WHERE "endpoint_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_subscriptions_event_types_idx" ON "project_subscriptions" USING gin ("event_types");--> statement-breakpoint
CREATE INDEX "project_subscriptions_routing_idx" ON "project_subscriptions" ("account_id","provider","connection_key","routing_key");--> statement-breakpoint
CREATE INDEX "project_wake_bots_entity_idx" ON "project_wake_bots" ("entity_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_webhook_destinations_name_uidx" ON "project_webhook_destinations" ("project_id","name") WHERE "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "project_webhook_reconciles_expiry_idx" ON "project_webhook_reconciles" ("created_at","project_id");--> statement-breakpoint
CREATE INDEX "project_webhook_reconciles_due_idx" ON "project_webhook_reconciles" (greatest("due_at", coalesce("retry_not_before", "due_at")),"project_id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "project_webhook_reconciles_claim_idx" ON "project_webhook_reconciles" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_webhook_registrations_project_idx" ON "project_webhook_registrations" ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "projects_forge_seed_targets_idx" ON "projects" ("git_provider","id") WHERE "forge_automation" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "projects_account_slug_uidx" ON "projects" ("account_id","slug");--> statement-breakpoint
CREATE INDEX "projects_account_id_idx" ON "projects" ("account_id");--> statement-breakpoint
CREATE INDEX "provider_event_receipts_ingress_event_fk_idx" ON "provider_event_receipts" ("ingress_lifecycle_subject_kind","task_id","ingress_lifecycle_event_id") WHERE "ingress_lifecycle_subject_kind" IS NOT NULL AND "task_id" IS NOT NULL AND "ingress_lifecycle_event_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "provider_event_receipts_repair_due_idx" ON "provider_event_receipts" (greatest("repair_due_at", coalesce("repair_retry_not_before", "repair_due_at")),"id") WHERE "repair_due_at" IS NOT NULL AND "repair_claim_token" IS NULL AND "repair_retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "provider_event_receipts_repair_claim_idx" ON "provider_event_receipts" ("repair_claim_until") WHERE "repair_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "provider_event_receipts_task_subject_received_idx" ON "provider_event_receipts" ("task_id","provider","provider_subject_id","received_at");--> statement-breakpoint
CREATE INDEX "provider_event_receipts_taskless_expiry_idx" ON "provider_event_receipts" ("received_at","id") WHERE "task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "replica_publication_recoveries_expiry_idx" ON "replica_publication_recoveries" ("created_at","id");--> statement-breakpoint
CREATE INDEX "replica_publication_recoveries_deadline_idx" ON "replica_publication_recoveries" ("deadline");--> statement-breakpoint
CREATE INDEX "result_attempt_member_approvals_parent_task_fk_idx" ON "result_attempt_member_approvals" ("parent_task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "result_attempt_member_approvals_replay_uidx" ON "result_attempt_member_approvals" ("task_id","actor_user_id","command_id");--> statement-breakpoint
CREATE INDEX "result_attempt_member_approvals_attempt_idx" ON "result_attempt_member_approvals" ("attempt_id");--> statement-breakpoint
CREATE INDEX "result_attempt_publications_provider_pr_idx" ON "result_attempt_publications" ("project_id","provider","provider_pull_request_id","created_at");--> statement-breakpoint
CREATE INDEX "result_attempts_coordinator_agent_id_idx" ON "result_attempts" ("coordinator_agent_id");--> statement-breakpoint
CREATE INDEX "result_attempts_released_publication_idx" ON "result_attempts" ("validation_standing","id") WHERE "state" = 'submitted';--> statement-breakpoint
CREATE INDEX "result_input_invalidation_intents_task_id_idx" ON "result_input_invalidation_intents" ("task_id") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_input_invalidation_intents_expiry_idx" ON "result_input_invalidation_intents" ("created_at","id") WHERE "task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "result_input_invalidation_intents_claim_idx" ON "result_input_invalidation_intents" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_input_invalidation_intents_pending_idx" ON "result_input_invalidation_intents" ("available_at","id") WHERE "consumed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "result_items_action_receipt_fk_idx" ON "result_items" ("project_id","action_receipt_id") WHERE "action_receipt_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_items_artifact_task_fk_idx" ON "result_items" ("project_id","artifact_task_id") WHERE "artifact_task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_items_direct_task_fk_idx" ON "result_items" ("project_id","direct_task_id") WHERE "direct_task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_items_project_id_snapshot_source_task_id_idx" ON "result_items" ("project_id","snapshot_source_task_id");--> statement-breakpoint
CREATE INDEX "result_items_artifact_task_id_artifact_id_idx" ON "result_items" ("artifact_task_id","artifact_id");--> statement-breakpoint
CREATE INDEX "result_items_snapshot_source_task_id_idx" ON "result_items" ("snapshot_source_task_id") WHERE "snapshot_source_task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_items_artifact_task_id_idx" ON "result_items" ("artifact_task_id") WHERE "artifact_task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_items_direct_task_id_idx" ON "result_items" ("direct_task_id") WHERE "direct_task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_items_accepted_result_id_idx" ON "result_items" ("accepted_result_id");--> statement-breakpoint
CREATE UNIQUE INDEX "result_items_attempt_document_proposal_uidx" ON "result_items" ("attempt_id","document_id") WHERE "document_proposal_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_items_document_id_idx" ON "result_items" ("document_id");--> statement-breakpoint
CREATE UNIQUE INDEX "result_member_merge_commands_attempt_live_uidx" ON "result_member_merge_commands" ("attempt_id") WHERE "state" <> 'rejected' AND NOT ("state" = 'abandoned' AND "provider_mutation_state" = 'not_started');--> statement-breakpoint
CREATE INDEX "result_reviews_action_event_fk_idx" ON "result_reviews" ("task_id","action_event_id") WHERE "action_event_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_reviews_owning_goal_task_fk_idx" ON "result_reviews" ("project_id","owning_goal_task_id") WHERE "owning_goal_task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_reviews_goalie_agent_id_idx" ON "result_reviews" ("goalie_agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "result_reviews_task_authority_uidx" ON "result_reviews" ("task_id",(CASE
          WHEN "actor_user_id" IS NOT NULL THEN 'user:' || "actor_user_id"
          WHEN coalesce("goalie_agent_id", "deleted_goalie_agent_id") IS NOT NULL THEN 'agent:' || coalesce("goalie_agent_id", "deleted_goalie_agent_id")::text
          WHEN "decision" = 'provider_merge' THEN 'provider'
          ELSE 'system:' || "ingress"
        END),"command_id") WHERE "owning_goal_task_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "result_reviews_goal_authority_uidx" ON "result_reviews" ("command_id") WHERE "owning_goal_task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_reviews_task_id_idx" ON "result_reviews" ("task_id");--> statement-breakpoint
CREATE INDEX "result_reviews_owning_goal_task_idx" ON "result_reviews" ("owning_goal_task_id");--> statement-breakpoint
CREATE INDEX "result_reviews_provider_merge_attempt_idx" ON "result_reviews" ("attempt_id","id") WHERE "decision" IN ('provider_merge', 'provider_close');--> statement-breakpoint
CREATE INDEX "result_reviews_document_publication_attempt_idx" ON "result_reviews" ("attempt_id") WHERE "document_publication" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "result_reviews_provider_event_receipt_uidx" ON "result_reviews" ("provider_event_receipt_id") WHERE "provider_event_receipt_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "roles_project_id_idx" ON "roles" ("project_id");--> statement-breakpoint
CREATE INDEX "roles_scope_project_id_idx" ON "roles" ("scope_project_id");--> statement-breakpoint
CREATE INDEX "roles_project_deleted_idx" ON "roles" ("project_id","deleted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "roles_project_name_active_uidx" ON "roles" ("project_id","name") WHERE "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "roles_search_vec_idx" ON "roles" USING gin ("search_vec");--> statement-breakpoint
CREATE INDEX "runtime_launch_keys_signed_at_idx" ON "runtime_launch_keys" ("signed_at");--> statement-breakpoint
CREATE INDEX "runtime_signal_receipts_expiry_idx" ON "runtime_signal_receipts" ("created_at","runtime_id","signal_id");--> statement-breakpoint
CREATE INDEX "runtime_signal_receipts_runtime_created_idx" ON "runtime_signal_receipts" ("runtime_id","created_at" DESC NULLS LAST,"signal_id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "runtime_signal_receipts_completed_retention_idx" ON "runtime_signal_receipts" ("runtime_id","created_at","signal_id") WHERE "result" IN ('completed', 'processed');--> statement-breakpoint
CREATE INDEX "runtime_signal_rejections_expiry_idx" ON "runtime_signal_rejections" ("first_rejected_at","runtime_id","signal_id");--> statement-breakpoint
CREATE INDEX "runtime_signal_rejections_runtime_last_idx" ON "runtime_signal_rejections" ("runtime_id","last_rejected_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "runtimes_account_id_idx" ON "runtimes" ("account_id");--> statement-breakpoint
CREATE INDEX "runtimes_status_account_idx" ON "runtimes" ("status","account_id");--> statement-breakpoint
CREATE INDEX "runtimes_assignee_user_id_idx" ON "runtimes" ("assignee_user_id");--> statement-breakpoint
CREATE INDEX "runtimes_usage_probe_due_idx" ON "runtimes" ("usage_probe_due_at") WHERE "usage_probe_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "runtimes_connection_lease_expiry_idx" ON "runtimes" (coalesce("connection_lease_at", '-infinity'::timestamptz),"id") WHERE "active_connection_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "runtimes_safety_check_due_idx" ON "runtimes" (greatest("safety_check_at", coalesce("safety_retry_not_before", "safety_check_at")),"id") WHERE "safety_check_at" IS NOT NULL AND "claim_token" IS NULL;--> statement-breakpoint
CREATE INDEX "runtimes_safety_claim_until_idx" ON "runtimes" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "scheduler_service_wakeups_due_idx" ON "scheduler_service_wakeups" ("due_at") WHERE "due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "scheduler_service_wakeups_lease_until_idx" ON "scheduler_service_wakeups" ("lease_until") WHERE "lease_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "scheduler_wakeups_due_idx" ON "scheduler_wakeups" ("due_at") WHERE "due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "scheduler_wakeups_lease_until_idx" ON "scheduler_wakeups" ("lease_until") WHERE "lease_until" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "secrets_scope_name_uidx" ON "secrets" ("scope","scope_id","name");--> statement-breakpoint
CREATE INDEX "secrets_account_idx" ON "secrets" ("account_id");--> statement-breakpoint
CREATE INDEX "secrets_kid_idx" ON "secrets" ("kid");--> statement-breakpoint
CREATE INDEX "session_exports_pending_idx" ON "session_exports" ("state","pending_expires_at");--> statement-breakpoint
CREATE INDEX "session_exports_expiry_idx" ON "session_exports" ("state","expires_at");--> statement-breakpoint
CREATE INDEX "session_exports_blob_idx" ON "session_exports" ("blob_id");--> statement-breakpoint
CREATE INDEX "sessions_user_id_idx" ON "sessions" ("user_id");--> statement-breakpoint
CREATE INDEX "sessions_expiry_idx" ON "sessions" ("expires_at","id");--> statement-breakpoint
CREATE INDEX "slack_breakout_intents_channel_id_idx" ON "slack_breakout_intents" ("channel_id");--> statement-breakpoint
CREATE INDEX "slack_breakout_intents_outbox_id_idx" ON "slack_breakout_intents" ("outbox_id");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_breakout_intents_offer_owner_uidx" ON "slack_breakout_intents" ("offer_id","owner_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_breakout_intents_active_owner_uidx" ON "slack_breakout_intents" ("task_id","owner_user_id") WHERE "state" = 'attached';--> statement-breakpoint
CREATE UNIQUE INDEX "slack_breakout_intents_owner_generation_uidx" ON "slack_breakout_intents" ("task_id","owner_user_id","generation");--> statement-breakpoint
CREATE INDEX "slack_canvas_publication_documents_expiry_idx" ON "slack_canvas_publication_documents" ("created_at","id") WHERE "materialized_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "slack_canvas_publication_documents_request_document_uidx" ON "slack_canvas_publication_documents" ("request_id","document_id");--> statement-breakpoint
CREATE INDEX "slack_canvas_publication_documents_document_idx" ON "slack_canvas_publication_documents" ("document_project_id","document_id","lineage_id");--> statement-breakpoint
CREATE INDEX "slack_canvas_publication_documents_owner_idx" ON "slack_canvas_publication_documents" ("account_id","actor_user_id");--> statement-breakpoint
CREATE INDEX "slack_canvas_publication_documents_host_idx" ON "slack_canvas_publication_documents" ("host_task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_canvas_publish_requests_opening_uidx" ON "slack_canvas_publish_requests" ("account_id","actor_user_id","request_nonce","selected_destination_task_channel_id");--> statement-breakpoint
CREATE INDEX "slack_canvas_publish_requests_task_idx" ON "slack_canvas_publish_requests" ("task_id","attempt_id");--> statement-breakpoint
CREATE INDEX "slack_canvas_publish_requests_owner_idx" ON "slack_canvas_publish_requests" ("account_id","actor_user_id");--> statement-breakpoint
CREATE INDEX "slack_channel_offers_source_channel_id_idx" ON "slack_channel_offers" ("source_channel_id");--> statement-breakpoint
CREATE INDEX "slack_channel_offers_agent_id_idx" ON "slack_channel_offers" ("agent_id");--> statement-breakpoint
CREATE INDEX "slack_channel_offers_outbox_id_idx" ON "slack_channel_offers" ("outbox_id");--> statement-breakpoint
CREATE INDEX "slack_channel_offers_grant_id_idx" ON "slack_channel_offers" ("grant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_channel_offers_identity_uidx" ON "slack_channel_offers" ("task_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_dm_chooser_choice_uidx" ON "slack_dm_chooser_choices" ("projection_id","choice_key");--> statement-breakpoint
CREATE INDEX "slack_dm_chooser_projections_create_op_id_idx" ON "slack_dm_chooser_projections" ("create_op_id");--> statement-breakpoint
CREATE INDEX "slack_dm_chooser_projections_last_op_id_idx" ON "slack_dm_chooser_projections" ("last_op_id");--> statement-breakpoint
CREATE INDEX "slack_dm_chooser_projections_quote_create_op_id_idx" ON "slack_dm_chooser_projections" ("quote_create_op_id");--> statement-breakpoint
CREATE INDEX "slack_dm_chooser_projections_quote_last_op_id_idx" ON "slack_dm_chooser_projections" ("quote_last_op_id");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_dm_chooser_generation_uidx" ON "slack_dm_chooser_projections" ("root_delivery_id","generation");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_handoff_card_renders_generation_uidx" ON "slack_handoff_card_renders" ("card_id","generation");--> statement-breakpoint
CREATE INDEX "slack_handoff_cards_channel_id_idx" ON "slack_handoff_cards" ("channel_id");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_handoff_cards_identity_uidx" ON "slack_handoff_cards" ("handoff_id","channel_id","purpose");--> statement-breakpoint
CREATE INDEX "slack_handoff_cards_due_idx" ON "slack_handoff_cards" ("repair_due_at","id") WHERE "repair_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "slack_installation_secrets_bot_token_fingerprint_idx" ON "slack_installation_secrets" ("bot_token_fingerprint");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_installation_secrets_account_workspace_uidx" ON "slack_installation_secrets" ("account_id","external_workspace_id");--> statement-breakpoint
CREATE INDEX "slack_result_card_projections_task_id_idx" ON "slack_result_card_projections" ("task_id");--> statement-breakpoint
CREATE INDEX "slack_result_card_projections_channel_id_idx" ON "slack_result_card_projections" ("channel_id");--> statement-breakpoint
CREATE INDEX "slack_result_card_projections_disclosure_grant_id_idx" ON "slack_result_card_projections" ("disclosure_grant_id");--> statement-breakpoint
CREATE INDEX "slack_result_card_projections_create_op_id_idx" ON "slack_result_card_projections" ("create_op_id");--> statement-breakpoint
CREATE INDEX "slack_result_card_projections_last_op_id_idx" ON "slack_result_card_projections" ("last_op_id");--> statement-breakpoint
CREATE INDEX "slack_result_card_projection_refresh_idx" ON "slack_result_card_projections" ("updated_at","id") WHERE "refresh_requested";--> statement-breakpoint
CREATE UNIQUE INDEX "slack_result_card_projection_identity_uidx" ON "slack_result_card_projections" ("attempt_id","channel_id","purpose");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_result_card_render_generation_uidx" ON "slack_result_card_renders" ("projection_id","generation");--> statement-breakpoint
CREATE INDEX "slack_review_capabilities_projection_id_idx" ON "slack_review_capabilities" ("projection_id");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_review_capabilities_token_hash_uidx" ON "slack_review_capabilities" ("token_hash");--> statement-breakpoint
CREATE INDEX "slack_review_capabilities_expires_idx" ON "slack_review_capabilities" ("expires_at");--> statement-breakpoint
CREATE INDEX "slack_review_capabilities_attempt_idx" ON "slack_review_capabilities" ("attempt_id");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_summary_drafts_offer_uidx" ON "slack_summary_drafts" ("offer_id");--> statement-breakpoint
CREATE INDEX "slack_unfurl_projections_task_id_idx" ON "slack_unfurl_projections" ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_unfurl_projections_message_url_uidx" ON "slack_unfurl_projections" ("account_integration_id","channel","message_ts","url_hash");--> statement-breakpoint
CREATE INDEX "slack_unfurl_projections_grant_idx" ON "slack_unfurl_projections" ("grant_id");--> statement-breakpoint
CREATE INDEX "slack_unfurl_projections_retention_idx" ON "slack_unfurl_projections" ("updated_at");--> statement-breakpoint
CREATE INDEX "spawn_credential_witnesses_effect_id_idx" ON "spawn_credential_witnesses" ("effect_id");--> statement-breakpoint
CREATE INDEX "spawn_credential_witnesses_task_id_idx" ON "spawn_credential_witnesses" ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "spawn_credential_witnesses_owner_uidx" ON "spawn_credential_witnesses" ("agent_id","generation","incarnation");--> statement-breakpoint
CREATE INDEX "task_agent_pause_scopes_pause_event_fk_idx" ON "task_agent_pause_scopes" ("pause_event_id");--> statement-breakpoint
CREATE INDEX "task_agent_pause_scopes_owner_idx" ON "task_agent_pause_scopes" ("resume_owner_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_agent_resume_owners_agent_uidx" ON "task_agent_resume_owners" ("agent_id");--> statement-breakpoint
CREATE INDEX "task_agent_resume_owners_task_idx" ON "task_agent_resume_owners" ("task_id");--> statement-breakpoint
CREATE INDEX "task_agent_resume_owners_admitted_runtime_idx" ON "task_agent_resume_owners" ("runtime_id","agent_id") WHERE "state" IN ('admitted','launching');--> statement-breakpoint
CREATE INDEX "task_bot_wakes_entity_idx" ON "task_bot_wakes" ("entity_id");--> statement-breakpoint
CREATE INDEX "task_bot_wakes_delivery_idx" ON "task_bot_wakes" ("delivery_id");--> statement-breakpoint
CREATE INDEX "task_card_changes_task_idx" ON "task_card_changes" ("project_id","task_id","card_change_seq");--> statement-breakpoint
CREATE INDEX "task_card_changes_delete_created_idx" ON "task_card_changes" ("created_at") WHERE "kind" = 'delete';--> statement-breakpoint
CREATE INDEX "task_channels_task_fk_idx" ON "task_channels" ("task_id");--> statement-breakpoint
CREATE INDEX "task_channels_recipient_agent_id_idx" ON "task_channels" ("recipient_agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_channels_logical_key_uidx" ON "task_channels" ("task_id","logical_key") WHERE NOT ("manual" AND "status" = 'closed' AND "closed_reason" IS NOT DISTINCT FROM 'detached');--> statement-breakpoint
CREATE UNIQUE INDEX "task_child_admissions_child_uidx" ON "task_child_admissions" ("child_task_identity");--> statement-breakpoint
CREATE INDEX "task_child_admissions_parent_idx" ON "task_child_admissions" ("parent_task_identity");--> statement-breakpoint
CREATE INDEX "task_child_admissions_link_idx" ON "task_child_admissions" ("source_project_identity","target_project_identity");--> statement-breakpoint
CREATE INDEX "task_child_admissions_parent_task_idx" ON "task_child_admissions" ("parent_task_id");--> statement-breakpoint
CREATE INDEX "task_child_admissions_child_task_idx" ON "task_child_admissions" ("child_task_id");--> statement-breakpoint
CREATE INDEX "task_document_attachments_granted_by_agent_id_idx" ON "task_document_attachments" ("granted_by_agent_id");--> statement-breakpoint
CREATE INDEX "task_document_attachments_revoked_by_agent_id_idx" ON "task_document_attachments" ("revoked_by_agent_id");--> statement-breakpoint
CREATE INDEX "task_document_attachments_task_project_id_task_id_idx" ON "task_document_attachments" ("task_project_id","task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_document_attachments_active_task_document_uidx" ON "task_document_attachments" ("task_id","document_id") WHERE "revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "task_effects_task_origin_kind_target_uidx" ON "task_effects" ("task_id","origin_key","effect_kind","target");--> statement-breakpoint
CREATE INDEX "task_effects_open_process_loss_idx" ON "task_effects" (("process_absent_at_seq" > "dispatch_connection_seq"),"id") WHERE "state" IN ('leased', 'ambiguous') AND "attempt_state" = 'dispatched' AND "process_absent_at_seq" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_effects_runtime_input_refusal_idx" ON "task_effects" ("state","id") WHERE "effect_kind" = 'runtime_input' AND "attempt_state" = 'dispatched' AND ("ambiguity_detail"->>'kind') = 'runtime_input_unknown_agent';--> statement-breakpoint
CREATE INDEX "task_effects_expired_recycle_stop_idx" ON "task_effects" ((CASE WHEN "effect_kind" = 'runtime_stop' AND "state" = 'leased'
    AND "attempt_state" = 'dispatched' THEN "lease_expires_at" END),"id") WHERE (CASE WHEN "effect_kind" = 'runtime_stop' AND "state" = 'leased'
    AND "attempt_state" = 'dispatched' THEN "lease_expires_at" END) IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_effects_open_recycle_stop_idx" ON "task_effects" ("state","lease_expires_at","id") WHERE "effect_kind" = 'runtime_stop' AND "state" IN ('leased', 'ambiguous') AND "attempt_state" = 'dispatched';--> statement-breakpoint
CREATE INDEX "task_effects_retained_application_idx" ON "task_effects" ("available_at","id") WHERE "effect_kind" = 'result_document_apply' AND "state" IN ('dead', 'succeeded') AND "result_document_execution_state" IS DISTINCT FROM 'released' AND "result_document_execution_state" IS DISTINCT FROM 'settled';--> statement-breakpoint
CREATE INDEX "task_effects_stranded_start_idx" ON "task_effects" (("ambiguity_detail"->>'kind'),"created_at","id") WHERE "effect_kind" IN ('runtime_spawn', 'runtime_wake') AND "state" = 'ambiguous' AND "attempt_state" = 'dispatched' AND ("payload"->>'firstStart') IS DISTINCT FROM 'true';--> statement-breakpoint
CREATE INDEX "task_effects_recycle_wedged_idx" ON "task_effects" ("last_error","id") WHERE "effect_kind" = 'worktree_cleanup' AND "state" = 'dead' AND "retry_gave_up_at" IS NULL AND jsonb_typeof("payload"->'executionGeneration') = 'number';--> statement-breakpoint
CREATE INDEX "task_effects_runtime_owner_due_idx" ON "task_effects" ("runtime_id",greatest("available_at", "retry_not_before")) WHERE "state" = 'pending' AND "retry_gave_up_at" IS NULL AND "runtime_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_effects_runtime_owner_lease_idx" ON "task_effects" ("runtime_id","lease_expires_at") WHERE "state" = 'leased' AND "retry_gave_up_at" IS NULL AND "runtime_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_effects_task_owner_due_idx" ON "task_effects" ("task_id",greatest("available_at", "retry_not_before")) WHERE "state" = 'pending' AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "task_effects_task_owner_lease_idx" ON "task_effects" ("task_id","lease_expires_at") WHERE "state" = 'leased' AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "task_effects_payload_runtime_due_idx" ON "task_effects" (("payload"->>'runtimeId'),greatest("available_at", "retry_not_before")) WHERE "state" = 'pending' AND "retry_gave_up_at" IS NULL AND "effect_kind" IN ('worktree_cleanup', 'agent_session_purge');--> statement-breakpoint
CREATE INDEX "task_effects_payload_runtime_lease_idx" ON "task_effects" (("payload"->>'runtimeId'),"lease_expires_at") WHERE "state" = 'leased' AND "retry_gave_up_at" IS NULL AND "effect_kind" IN ('worktree_cleanup', 'agent_session_purge');--> statement-breakpoint
CREATE INDEX "task_effects_kind_lease_idx" ON "task_effects" ("effect_kind","lease_expires_at") WHERE "state" = 'leased' AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "task_effects_kind_due_idx" ON "task_effects" ("effect_kind",greatest("available_at", "retry_not_before")) WHERE "state" = 'pending' AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "task_effects_manager_repair_due_idx" ON "task_effects" (greatest("available_at", "retry_not_before")) WHERE "state" = 'pending' AND "retry_gave_up_at" IS NULL AND "effect_kind" = 'db_repair' AND split_part("payload"->>'repairKey', ':', 1) = 'manager_spawn_complete';--> statement-breakpoint
CREATE INDEX "task_effects_manager_repair_lease_idx" ON "task_effects" ("lease_expires_at") WHERE "state" = 'leased' AND "retry_gave_up_at" IS NULL AND "effect_kind" = 'db_repair' AND split_part("payload"->>'repairKey', ':', 1) = 'manager_spawn_complete';--> statement-breakpoint
CREATE INDEX "task_effects_conversation_repair_due_idx" ON "task_effects" (greatest("available_at", "retry_not_before")) WHERE "state" = 'pending' AND "retry_gave_up_at" IS NULL AND "effect_kind" = 'db_repair' AND split_part("payload"->>'repairKey', ':', 1) IN ('conversation_revive', 'conversation_wake');--> statement-breakpoint
CREATE INDEX "task_effects_conversation_repair_lease_idx" ON "task_effects" ("lease_expires_at") WHERE "state" = 'leased' AND "retry_gave_up_at" IS NULL AND "effect_kind" = 'db_repair' AND split_part("payload"->>'repairKey', ':', 1) IN ('conversation_revive', 'conversation_wake');--> statement-breakpoint
CREATE INDEX "task_effects_runtime_owner_id_idx" ON "task_effects" ("runtime_id","id") WHERE "runtime_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_effects_active_agent_kind_idx" ON "task_effects" ("agent_id","effect_kind","execution_generation") WHERE "state" IN ('pending', 'leased', 'ambiguous');--> statement-breakpoint
CREATE INDEX "task_effects_idle_park_guard_idx" ON "task_effects" ((CASE WHEN "effect_kind" IN ('runtime_spawn', 'runtime_wake', 'runtime_stop')
          THEN "agent_id" ELSE "task_id" END),(CASE WHEN "effect_kind" = 'agent_spawn_request' THEN "target"
          WHEN "effect_kind" = 'db_repair' THEN "payload"->'dreamWake'->>'agentId'
          ELSE "execution_generation"::text END),"id" NULLS FIRST) WHERE "state" IN ('pending', 'leased', 'ambiguous') AND ("effect_kind"
          IN ('runtime_spawn', 'runtime_wake', 'runtime_stop', 'agent_spawn_request')
          OR ("effect_kind" = 'db_repair' AND "payload"->>'repairKey' LIKE 'dream_wake:%'))
          AND (CASE WHEN "effect_kind" IN ('runtime_spawn', 'runtime_wake', 'runtime_stop')
            THEN "agent_id" ELSE "task_id" END) IS NOT NULL
          AND (CASE WHEN "effect_kind" = 'agent_spawn_request' THEN "target"
            WHEN "effect_kind" = 'db_repair' THEN "payload"->'dreamWake'->>'agentId'
            ELSE "execution_generation"::text END) IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_effects_retained_stop_runtime_idx" ON "task_effects" ("runtime_id","agent_id","execution_generation") WHERE "effect_kind" = 'runtime_stop' AND "state" IN ('pending', 'leased', 'ambiguous');--> statement-breakpoint
CREATE INDEX "task_effects_live_recycle_stop_idx" ON "task_effects" ("task_id","agent_id",("payload"->>'validatorRecycleToken')) WHERE "effect_kind" = 'runtime_stop' AND "state" IN ('pending', 'leased', 'ambiguous')
          AND "payload"->>'validatorRecycleToken' IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_effects_pending_claim_idx" ON "task_effects" ("state","available_at","id") WHERE "state" = 'pending';--> statement-breakpoint
CREATE INDEX "task_effects_pending_kind_claim_idx" ON "task_effects" ("state","effect_kind","available_at","id") WHERE "state" = 'pending';--> statement-breakpoint
CREATE INDEX "task_effects_repair_key_idx" ON "task_effects" (("payload"->>'repairKey')) WHERE "effect_kind" = 'db_repair';--> statement-breakpoint
CREATE INDEX "task_effects_fork_batch_capacity_idx" ON "task_effects" ((("payload"->'forkBatch'->>'sourceAgentId')::integer)) WHERE "effect_kind" = 'db_repair' AND "state" IN ('pending', 'leased', 'ambiguous') AND "payload"->>'repairKey' LIKE 'fork_batch:%' AND "payload"->'forkBatch'->>'sourceReserved' = 'true';--> statement-breakpoint
CREATE INDEX "task_effects_runtime_committed_start_idx" ON "task_effects" ("runtime_id") WHERE "effect_kind" IN ('runtime_spawn','runtime_wake') AND "state" IN ('pending','leased','ambiguous') AND ("dispatched_at" IS NOT NULL OR "state"='ambiguous');--> statement-breakpoint
CREATE INDEX "task_effects_runtime_unsent_owner_idx" ON "task_effects" ("runtime_id","task_id","agent_id","execution_generation","spawn_incarnation_id") WHERE "effect_kind" IN ('runtime_spawn','runtime_wake') AND "state" IN ('pending','leased') AND "dispatched_at" IS NULL AND "agent_id"="target";--> statement-breakpoint
CREATE INDEX "task_effects_runtime_start_demand_idx" ON "task_effects" ("runtime_id","demand_at",coalesce("demand_order_id", "id")) WHERE "effect_kind" IN ('runtime_spawn', 'runtime_wake') AND "state" IN ('pending', 'leased', 'ambiguous');--> statement-breakpoint
CREATE INDEX "task_effects_runtime_request_demand_idx" ON "task_effects" ("demand_at",coalesce("demand_order_id", "id")) WHERE "effect_kind" = 'agent_spawn_request' AND "state" IN ('pending', 'leased');--> statement-breakpoint
CREATE INDEX "task_effects_task_id_idx" ON "task_effects" ("task_id");--> statement-breakpoint
CREATE INDEX "task_effects_agent_active_runtime_input_idx" ON "task_effects" ("agent_id","task_id","id") WHERE "effect_kind" = 'runtime_input' AND "state" IN ('pending', 'leased', 'ambiguous');--> statement-breakpoint
CREATE INDEX "task_effects_task_pending_runtime_input_idx" ON "task_effects" ("task_id","id") WHERE "effect_kind" = 'runtime_input' AND "state" IN ('pending', 'leased', 'ambiguous');--> statement-breakpoint
CREATE INDEX "task_effects_lease_expires_at_idx" ON "task_effects" ("state","lease_expires_at","id") WHERE "state" = 'leased';--> statement-breakpoint
CREATE UNIQUE INDEX "task_effects_live_agent_spawn_request_uidx" ON "task_effects" ("task_id","target") WHERE "state" IN ('pending', 'leased', 'ambiguous') AND ("effect_kind" = 'agent_spawn_request' OR ("effect_kind" = 'db_repair' AND "payload"->>'repairKey' LIKE 'agent_spawn:%'));--> statement-breakpoint
CREATE UNIQUE INDEX "task_effects_live_runtime_spawn_owner_uidx" ON "task_effects" ("task_id","agent_id","execution_generation") WHERE "effect_kind" IN ('runtime_spawn', 'runtime_wake') AND "state" IN ('pending', 'leased', 'ambiguous');--> statement-breakpoint
CREATE INDEX "task_followup_cycle_owners_closed_event_fk_idx" ON "task_followup_cycle_owners" ("task_id","closed_event_id");--> statement-breakpoint
CREATE INDEX "task_followup_cycle_owners_reopened_event_fk_idx" ON "task_followup_cycle_owners" ("task_id","reopened_event_id");--> statement-breakpoint
CREATE INDEX "task_followup_cycle_owners_task_agent_fk_idx" ON "task_followup_cycle_owners" ("task_id","agent_id");--> statement-breakpoint
CREATE INDEX "task_followup_cycle_owners_agent_idx" ON "task_followup_cycle_owners" ("agent_id");--> statement-breakpoint
CREATE INDEX "task_handoffs_target_task_id_idx" ON "task_handoffs" ("target_task_id");--> statement-breakpoint
CREATE INDEX "task_handoffs_source_coordinator_agent_id_idx" ON "task_handoffs" ("source_coordinator_agent_id");--> statement-breakpoint
CREATE INDEX "task_handoffs_reopen_owner_agent_id_idx" ON "task_handoffs" ("reopen_owner_agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_handoffs_source_key_uidx" ON "task_handoffs" ("account_id","source_task_identity","caller_key");--> statement-breakpoint
CREATE UNIQUE INDEX "task_handoffs_target_uidx" ON "task_handoffs" ("target_task_identity");--> statement-breakpoint
CREATE INDEX "task_handoffs_source_idx" ON "task_handoffs" ("source_task_id");--> statement-breakpoint
CREATE INDEX "task_handoffs_coordinator_due_idx" ON "task_handoffs" ("coordinator_next_attempt_at") WHERE "return_state" IN ('admitted', 'enqueued', 'removed_before_consumption') AND "coordinator_next_attempt_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_handoffs_notice_due_idx" ON "task_handoffs" ("notice_due_at") WHERE "notice_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_handoffs_missing_target_idx" ON "task_handoffs" ("target_task_id","id") WHERE "terminal_transition_id" IS NULL;--> statement-breakpoint
CREATE INDEX "task_handoffs_target_deleted_pending_idx" ON "task_handoffs" ("tombstone_state","id") WHERE "return_state" IN ('admitted', 'enqueued', 'removed_before_consumption') AND "notice_exemption" IS DISTINCT FROM 'target_deleted';--> statement-breakpoint
CREATE UNIQUE INDEX "task_input_mailbox_delivery_uidx" ON "task_input_mailbox" ("task_id","delivery_id");--> statement-breakpoint
CREATE INDEX "task_input_mailbox_task_sequence_idx" ON "task_input_mailbox" ("task_id","sequence") WHERE "drained_at" IS NULL;--> statement-breakpoint
CREATE INDEX "task_input_mailbox_exhausted_idx" ON "task_input_mailbox" ("sequence") WHERE "drained_at" IS NULL AND "retry_gave_up_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_input_mailbox_due_idx" ON "task_input_mailbox" (greatest("due_at", coalesce("retry_not_before", "due_at")),"id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "task_input_mailbox_lease_idx" ON "task_input_mailbox" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_input_mailbox_delivery_idx" ON "task_input_mailbox" ("delivery_id") WHERE "drained_at" IS NULL;--> statement-breakpoint
CREATE INDEX "task_labels_project_position_idx" ON "task_labels" ("project_id","position");--> statement-breakpoint
CREATE INDEX "task_participants_user_idx" ON "task_participants" ("user_id");--> statement-breakpoint
CREATE INDEX "task_pause_fork_cancellations_agent_fk_idx" ON "task_pause_fork_cancellations" ("agent_id");--> statement-breakpoint
CREATE INDEX "task_pause_fork_cancellations_task_idx" ON "task_pause_fork_cancellations" ("task_id");--> statement-breakpoint
CREATE INDEX "task_plan_cycle_claims_project_task_fk_idx" ON "task_plan_cycle_claims" ("project_id","task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_results_open_task_uidx" ON "task_results" ("task_id") WHERE "state" = 'open';--> statement-breakpoint
CREATE INDEX "task_results_task_cycle_idx" ON "task_results" ("task_id","cycle");--> statement-breakpoint
CREATE INDEX "task_retention_claims_lease_owner_idx" ON "task_retention_claims" ("lease_owner_task_id");--> statement-breakpoint
CREATE INDEX "task_states_phase_idx" ON "task_states" ("phase");--> statement-breakpoint
CREATE INDEX "task_subscriptions_channel_id_idx" ON "task_subscriptions" ("channel_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_subscriptions_dedupe_uidx" ON "task_subscriptions" ("key_scope","key") WHERE "purpose" = 'dedupe' AND "status" = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX "task_subscriptions_continuation_uidx" ON "task_subscriptions" ("key_scope","key") WHERE "purpose" = 'continuation' AND "status" IN ('open', 'reopenable', 'pending_root');--> statement-breakpoint
CREATE INDEX "task_subscriptions_task_idx" ON "task_subscriptions" ("task_id");--> statement-breakpoint
CREATE INDEX "task_subscriptions_ordering_group_idx" ON "task_subscriptions" ("ordering_group_id") WHERE "ordering_group_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_subscriptions_closed_idx" ON "task_subscriptions" ("closed_at") WHERE "closed_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_subscriptions_loop_idx" ON "task_subscriptions" ("loop_id");--> statement-breakpoint
CREATE INDEX "task_subscriptions_trigger_events_idx" ON "task_subscriptions" USING gin ("trigger_event_types");--> statement-breakpoint
CREATE INDEX "task_subscriptions_holder_revision_idx" ON "task_subscriptions" ("account_id","trigger_provider","trigger_connection_key","loop_revision_id") WHERE "status" IN ('open', 'reopenable') AND ("key_scope" LIKE 'loop:%' OR "key_scope" LIKE 'dedupe:loop:%');--> statement-breakpoint
CREATE INDEX "task_wireframe_attachments_project_task_fk_idx" ON "task_wireframe_attachments" ("project_id","task_id");--> statement-breakpoint
CREATE INDEX "task_wireframe_attachments_wireframe_idx" ON "task_wireframe_attachments" ("wireframe_id","task_id");--> statement-breakpoint
CREATE INDEX "tasks_inbox_delivery_fk_idx" ON "tasks" ("inbox_delivery_id") WHERE "inbox_delivery_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_task_data_retention_due_at_idx" ON "tasks" (greatest("task_data_retention_due_at", coalesce("task_data_retention_retry_not_before", "task_data_retention_due_at")),"id") WHERE "task_data_retention_due_at" IS NOT NULL AND "task_data_retention_claim_token" IS NULL AND "task_data_retention_retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "tasks_task_data_retention_claim_idx" ON "tasks" ("task_data_retention_claim_until") WHERE "task_data_retention_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_conversation_retention_due_at_idx" ON "tasks" (greatest("conversation_retention_due_at", coalesce("conversation_retention_retry_not_before", "conversation_retention_due_at")),"id") WHERE "conversation_retention_due_at" IS NOT NULL AND "conversation_retention_claim_token" IS NULL AND "conversation_retention_retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "tasks_conversation_retention_claim_idx" ON "tasks" ("conversation_retention_claim_until") WHERE "conversation_retention_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_review_notify_due_at_idx" ON "tasks" (greatest("review_notify_due_at", coalesce("review_notify_retry_not_before", "review_notify_due_at")),"id") WHERE "review_notify_due_at" IS NOT NULL AND "review_notify_claim_token" IS NULL AND "review_notify_retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "tasks_review_notify_claim_idx" ON "tasks" ("review_notify_claim_until") WHERE "review_notify_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_quiescence_due_at_idx" ON "tasks" (greatest("quiescence_due_at", coalesce("quiescence_retry_not_before", "quiescence_due_at")),"id") WHERE "quiescence_due_at" IS NOT NULL AND "quiescence_claim_token" IS NULL AND "quiescence_retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "tasks_quiescence_claim_idx" ON "tasks" ("quiescence_claim_until") WHERE "quiescence_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_condition_check_due_at_idx" ON "tasks" (greatest("condition_check_due_at", coalesce("condition_check_retry_not_before", "condition_check_due_at")),"id") WHERE "condition_check_due_at" IS NOT NULL AND "condition_check_claim_token" IS NULL AND "condition_check_retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "tasks_condition_check_claim_idx" ON "tasks" ("condition_check_claim_until") WHERE "condition_check_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_project_number_uidx" ON "tasks" ("project_id","number");--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_pat_host_per_user_uidx" ON "tasks" ("project_id","created_by") WHERE kind = 'manager' AND "workflow_id" IS NULL;--> statement-breakpoint
CREATE INDEX "tasks_project_id_idx" ON "tasks" ("project_id");--> statement-breakpoint
CREATE INDEX "tasks_project_source_idx" ON "tasks" ("project_id","source");--> statement-breakpoint
CREATE INDEX "tasks_pat_host_kind_idx" ON "tasks" ("kind","id") WHERE "workflow_id" IS NULL;--> statement-breakpoint
CREATE INDEX "tasks_related_idx" ON "tasks" ("related_task_id");--> statement-breakpoint
CREATE INDEX "tasks_label_idx" ON "tasks" ("label_id");--> statement-breakpoint
CREATE INDEX "tasks_runtime_pin_idx" ON "tasks" ("runtime_id","id") WHERE "runtime_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_runtime_auto_start_idx" ON "tasks" ("runtime_id","id") WHERE "runtime_id" IS NOT NULL AND "auto_start_requested_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_auto_start_requested_idx" ON "tasks" ("auto_start_requested_at","id") WHERE "auto_start_requested_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_scheduler_ci_notification_candidates_idx" ON "tasks" ("id") WHERE "ci_green_notified_at" IS NULL;--> statement-breakpoint
CREATE INDEX "tasks_red_notification_missing_idx" ON "tasks" ("id") WHERE "red_notified_at" IS NULL;--> statement-breakpoint
CREATE INDEX "tasks_red_notification_set_idx" ON "tasks" ("id") WHERE "red_notified_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_goal_task_id_idx" ON "tasks" ("goal_task_id");--> statement-breakpoint
CREATE INDEX "tasks_parent_task_id_idx" ON "tasks" ("parent_task_id");--> statement-breakpoint
CREATE INDEX "tasks_project_card_change_seq_idx" ON "tasks" ("project_id","card_change_seq");--> statement-breakpoint
CREATE INDEX "tasks_search_vec_idx" ON "tasks" USING gin ("search_vec");--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_creation_command_uidx" ON "tasks" ("creation_command_scope","creation_command_scope_id","creation_command_id") WHERE "creation_command_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_replacement_source_attempt_uidx" ON "tasks" ("project_id","replacement_source_attempt_id") WHERE "replacement_source_attempt_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "todos_created_by_agent_id_idx" ON "todos" ("created_by_agent_id");--> statement-breakpoint
CREATE INDEX "todos_open_target_agent_idx" ON "todos" ("target_agent_id") WHERE "completed" = false;--> statement-breakpoint
CREATE INDEX "todos_open_outbound_agent_nudge_idx" ON "todos" ("created_by_agent_id") WHERE "completed" = false AND "kind" IN ('question', 'blocker', 'assignment');--> statement-breakpoint
CREATE INDEX "todos_open_parent_idx" ON "todos" ("parent_todo_id") WHERE "completed" = false;--> statement-breakpoint
CREATE INDEX "todos_open_blocker_task_target_idx" ON "todos" ("task_id","target_agent_id","created_at") WHERE "completed" = false AND "kind" = 'blocker' AND "target_type" = 'agent';--> statement-breakpoint
CREATE INDEX "todos_target_agent_id_idx" ON "todos" ("target_agent_id");--> statement-breakpoint
CREATE INDEX "todos_parent_todo_id_idx" ON "todos" ("parent_todo_id");--> statement-breakpoint
CREATE INDEX "todos_task_id_idx" ON "todos" ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "todos_task_seq_uidx" ON "todos" ("task_id","seq");--> statement-breakpoint
CREATE INDEX "todos_task_kind_completed_created_idx" ON "todos" ("task_id","kind","completed","created_at");--> statement-breakpoint
CREATE INDEX "todos_open_user_question_idx" ON "todos" ("target_user") WHERE "completed" = false AND "kind" = 'question' AND "target_type" = 'user';--> statement-breakpoint
CREATE INDEX "todos_task_open_user_question_idx" ON "todos" ("task_id","id") WHERE "completed" = false AND "kind" = 'question' AND "target_type" = 'user';--> statement-breakpoint
CREATE INDEX "todos_linked_todo_id_idx" ON "todos" ("linked_todo_id");--> statement-breakpoint
CREATE INDEX "ui_membership_invalidations_account_user_idx" ON "ui_membership_invalidations" ("account_id","user_id");--> statement-breakpoint
CREATE INDEX "uploads_task_id_idx" ON "uploads" ("task_id");--> statement-breakpoint
CREATE INDEX "uploads_blob_idx" ON "uploads" ("blob_id");--> statement-breakpoint
CREATE INDEX "uploads_project_task_idx" ON "uploads" ("project_id","task_id");--> statement-breakpoint
CREATE INDEX "uploads_project_draft_idx" ON "uploads" ("project_id","draft_id");--> statement-breakpoint
CREATE INDEX "user_api_tokens_agent_id_idx" ON "user_api_tokens" ("agent_id");--> statement-breakpoint
CREATE INDEX "user_api_tokens_user_id_idx" ON "user_api_tokens" ("user_id");--> statement-breakpoint
CREATE INDEX "user_api_tokens_account_id_idx" ON "user_api_tokens" ("account_id");--> statement-breakpoint
CREATE INDEX "user_api_tokens_project_id_idx" ON "user_api_tokens" ("project_id");--> statement-breakpoint
CREATE INDEX "user_notifications_expiry_idx" ON "user_notifications" ("created_at","id") WHERE "task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "user_notifications_task_id_idx" ON "user_notifications" ("task_id");--> statement-breakpoint
CREATE INDEX "user_notifications_condition_check_at_idx" ON "user_notifications" (greatest("condition_check_at", coalesce("condition_check_retry_not_before", "condition_check_at")),"id") WHERE "condition_check_at" IS NOT NULL AND "condition_check_claim_token" IS NULL AND "condition_check_retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "user_notifications_condition_check_claim_idx" ON "user_notifications" ("condition_check_claim_until") WHERE "condition_check_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "user_notifications_pending_episode_idx" ON "user_notifications" ("user_id","task_id","severity") WHERE "state" = 'pending';--> statement-breakpoint
CREATE INDEX "user_notifications_user_state_idx" ON "user_notifications" ("user_id","state");--> statement-breakpoint
CREATE INDEX "user_notifications_pending_subject_idx" ON "user_notifications" ((CASE WHEN "state" = 'pending' THEN "subject_ref" END)) WHERE (CASE WHEN "state" = 'pending' THEN "subject_ref" END) IS NOT NULL;--> statement-breakpoint
CREATE INDEX "user_notifications_pending_reconcile_idx" ON "user_notifications" ("id") WHERE "state" = 'pending';--> statement-breakpoint
CREATE INDEX "user_notifications_push_due_idx" ON "user_notifications" ((CASE WHEN "state" = 'pending' THEN greatest("push_due_at", "push_retry_not_before") END),"id") WHERE "push_status" = 'queued' AND "push_retry_gave_up_at" IS NULL AND "push_claim_token" IS NULL AND "push_due_at" IS NOT NULL
          AND ((CASE WHEN "state" = 'pending' THEN greatest("push_due_at", "push_retry_not_before") END)) IS NOT NULL;--> statement-breakpoint
CREATE INDEX "user_notifications_push_claim_expiry_idx" ON "user_notifications" ((CASE WHEN "state" = 'pending' THEN "push_claimed_until" END)) WHERE "push_status" = 'queued' AND "push_retry_gave_up_at" IS NULL AND "push_claim_token" IS NOT NULL
          AND ((CASE WHEN "state" = 'pending' THEN "push_claimed_until" END)) IS NOT NULL;--> statement-breakpoint
CREATE INDEX "user_task_seen_task_id_idx" ON "user_task_seen" ("task_id");--> statement-breakpoint
CREATE INDEX "user_task_up_next_task_id_idx" ON "user_task_up_next" ("task_id");--> statement-breakpoint
CREATE INDEX "user_task_up_next_user_project_idx" ON "user_task_up_next" ("user_id","project_id");--> statement-breakpoint
CREATE INDEX "users_name_idx" ON "users" ("name");--> statement-breakpoint
CREATE INDEX "users_created_at_id_idx" ON "users" ("created_at","id");--> statement-breakpoint
CREATE INDEX "validation_findings_lineage_root_idx" ON "validation_findings" ("lineage_root_finding_id");--> statement-breakpoint
CREATE INDEX "validation_findings_reverify_validation_idx" ON "validation_findings" ("reverify_validation_id");--> statement-breakpoint
CREATE INDEX "validation_findings_carried_to_task_idx" ON "validation_findings" ("carried_to_task_id");--> statement-breakpoint
CREATE INDEX "validation_rounds_project_task_fk_idx" ON "validation_rounds" ("project_id","task_id");--> statement-breakpoint
CREATE INDEX "validation_rounds_task_id_plan_id_idx" ON "validation_rounds" ("task_id","plan_id");--> statement-breakpoint
CREATE INDEX "validation_rounds_repair_due_at_idx" ON "validation_rounds" (greatest("repair_due_at", coalesce("repair_retry_not_before", "repair_due_at")),"id") WHERE "repair_due_at" IS NOT NULL AND "repair_claim_token" IS NULL AND "repair_retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "validation_rounds_repair_claim_idx" ON "validation_rounds" ("repair_claim_until") WHERE "repair_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "validation_rounds_task_kind_active_uidx" ON "validation_rounds" ("task_id","target_kind") WHERE "status" NOT IN ('settled', 'cancelled');--> statement-breakpoint
CREATE UNIQUE INDEX "validation_rounds_task_cancellation_command_uidx" ON "validation_rounds" ("task_id","cancellation_command_id") WHERE "cancellation_command_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "validations_queued_validator_idx" ON "validations" ("validator_agent_id","round_id") WHERE "status" = 'queued';--> statement-breakpoint
CREATE INDEX "validations_project_task_fk_idx" ON "validations" ("project_id","task_id");--> statement-breakpoint
CREATE INDEX "validations_validator_agent_id_idx" ON "validations" ("validator_agent_id");--> statement-breakpoint
CREATE INDEX "validations_requested_by_agent_id_idx" ON "validations" ("requested_by_agent_id");--> statement-breakpoint
CREATE INDEX "validations_requester_task_id_idx" ON "validations" ("requester_task_id");--> statement-breakpoint
CREATE INDEX "validations_task_id_idx" ON "validations" ("task_id");--> statement-breakpoint
CREATE INDEX "validations_plan_id_idx" ON "validations" ("plan_id");--> statement-breakpoint
CREATE INDEX "validations_assignment_todo_idx" ON "validations" ("assignment_todo_id");--> statement-breakpoint
CREATE INDEX "validations_round_id_idx" ON "validations" ("round_id");--> statement-breakpoint
CREATE UNIQUE INDEX "validations_completion_command_uidx" ON "validations" ("completion_command_scope_task_id","completion_command_id") WHERE "completion_command_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "validations_target_reviewer_purpose_active_uidx" ON "validations" ("task_id","kind",coalesce("plan_id", ''),coalesce("attempt_id", ''),coalesce("requested_role_id", ''),coalesce("purpose", ''),coalesce("validator_agent_id", 0)) WHERE "round_id" IS NOT NULL AND "status" IN ('queued', 'running');--> statement-breakpoint
CREATE UNIQUE INDEX "validations_validator_reservation_active_uidx" ON "validations" ("validator_agent_id","validator_execution_generation") WHERE "reserved_runtime_id" IS NOT NULL AND "status" IN ('queued', 'running');--> statement-breakpoint
CREATE INDEX "validations_runtime_running_idx" ON "validations" ("reserved_runtime_id","id") WHERE "status" = 'running';--> statement-breakpoint
CREATE INDEX "validations_task_completed_result_latest_idx" ON "validations" ("task_id","completed_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "kind" = 'result' AND "status" = 'completed' AND "completed_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "webhook_deliveries_expiry_idx" ON "webhook_deliveries" ("created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_deliveries_installation_delivery_uidx" ON "webhook_deliveries" ("installation_id","delivery_id") WHERE "scope" = 'installation';--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_deliveries_project_delivery_uidx" ON "webhook_deliveries" ("project_id","delivery_id") WHERE "scope" = 'project';--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_deliveries_app_delivery_uidx" ON "webhook_deliveries" ("delivery_id") WHERE "scope" = 'app';--> statement-breakpoint
CREATE INDEX "webhook_deliveries_failed_due_idx" ON "webhook_deliveries" ("next_attempt_at") WHERE "status" = 'failed' AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "webhook_deliveries_claimed_lease_idx" ON "webhook_deliveries" ("lease_until") WHERE "status" = 'claimed';--> statement-breakpoint
CREATE INDEX "wireframe_revisions_actor_agent_id_idx" ON "wireframe_revisions" ("actor_agent_id");--> statement-breakpoint
CREATE INDEX "wireframe_revisions_acting_task_id_idx" ON "wireframe_revisions" ("acting_task_id");--> statement-breakpoint
CREATE INDEX "wireframe_revisions_project_wireframe_idx" ON "wireframe_revisions" ("project_id","wireframe_id","version");--> statement-breakpoint
CREATE INDEX "wireframes_created_by_agent_id_idx" ON "wireframes" ("created_by_agent_id");--> statement-breakpoint
CREATE INDEX "wireframes_source_task_id_idx" ON "wireframes" ("source_task_id");--> statement-breakpoint
CREATE INDEX "wireframes_project_updated_idx" ON "wireframes" ("project_id","updated_at","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "workflows_manager_active_uidx" ON "workflows" ("project_id") WHERE "is_manager_workflow" AND "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "workflows_project_id_idx" ON "workflows" ("project_id");--> statement-breakpoint
CREATE INDEX "workflows_project_deleted_idx" ON "workflows" ("project_id","deleted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "workflows_project_name_active_uidx" ON "workflows" ("project_id","name") WHERE "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "workflows_search_vec_idx" ON "workflows" USING gin ("search_vec");--> statement-breakpoint
ALTER TABLE "account_integration_entities" ADD CONSTRAINT "account_integration_entities_integration_fkey" FOREIGN KEY ("account_integration_id") REFERENCES "account_integrations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "account_integration_projects" ADD CONSTRAINT "account_integration_projects_integration_fkey" FOREIGN KEY ("account_id","account_integration_id") REFERENCES "account_integrations"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "account_integration_projects" ADD CONSTRAINT "account_integration_projects_project_fkey" FOREIGN KEY ("account_id","project_id") REFERENCES "projects"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD CONSTRAINT "account_integrations_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD CONSTRAINT "account_integrations_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "account_keys" ADD CONSTRAINT "account_keys_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_rules" ADD CONSTRAINT "agent_rules_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_rules" ADD CONSTRAINT "agent_rules_source_memory_id_memories_id_fkey" FOREIGN KEY ("source_memory_id") REFERENCES "memories"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_role_id_roles_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_execution_project_id_projects_id_fkey" FOREIGN KEY ("execution_project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_last_lifecycle_event_fkey" FOREIGN KEY ("task_id","id","last_lifecycle_event_id") REFERENCES "events"("lifecycle_task_id","lifecycle_agent_id","id");--> statement-breakpoint
ALTER TABLE "analytics_archived_agents" ADD CONSTRAINT "analytics_archived_agents_tJOZUhYW4Y2B_fkey" FOREIGN KEY ("task_id") REFERENCES "analytics_archived_tasks"("task_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "analytics_archived_documents" ADD CONSTRAINT "analytics_archived_documents_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "analytics_archived_dreams" ADD CONSTRAINT "analytics_archived_dreams_SOt09vNCCvMD_fkey" FOREIGN KEY ("task_id") REFERENCES "analytics_archived_tasks"("task_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "analytics_archived_tasks" ADD CONSTRAINT "analytics_archived_tasks_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "analytics_archived_tasks" ADD CONSTRAINT "analytics_archived_tasks_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_blob_id_file_blobs_id_fkey" FOREIGN KEY ("blob_id") REFERENCES "file_blobs"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "canvas_import_requests" ADD CONSTRAINT "canvas_import_requests_host_task_id_tasks_id_fkey" FOREIGN KEY ("host_task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "code_ownership_records" ADD CONSTRAINT "code_ownership_records_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "code_ownership_records" ADD CONSTRAINT "code_ownership_records_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "credential_accounts" ADD CONSTRAINT "credential_accounts_g9bryVjxpLC8_fkey" FOREIGN KEY ("gitlab_instance_id") REFERENCES "account_integrations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "credential_accounts" ADD CONSTRAINT "credential_accounts_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "diff_snapshots" ADD CONSTRAINT "diff_snapshots_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "diff_snapshots" ADD CONSTRAINT "diff_snapshots_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "diff_snapshots" ADD CONSTRAINT "diff_snapshots_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "diff_snapshots" ADD CONSTRAINT "diff_snapshots_blob_id_file_blobs_id_fkey" FOREIGN KEY ("blob_id") REFERENCES "file_blobs"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_binding_work" ADD CONSTRAINT "document_binding_work_binding_fkey" FOREIGN KEY ("project_id","binding_id") REFERENCES "document_bindings"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_created_by_user_id_users_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_project_document_fkey" FOREIGN KEY ("project_id","document_id") REFERENCES "documents"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_project_integration_fkey" FOREIGN KEY ("account_id","project_id","account_integration_id","project_integration_id") REFERENCES "project_integrations"("account_id","project_id","account_integration_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_current_observation_fkey" FOREIGN KEY ("project_id","id","document_id","current_observation_id") REFERENCES "document_observations"("project_id","binding_id","document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_scope_entity_fkey" FOREIGN KEY ("provider_scope_id","integration_entity_id") REFERENCES "integration_entities"("provider_scope_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_account_integration_fkey" FOREIGN KEY ("account_id","account_integration_id") REFERENCES "account_integrations"("account_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_desired_revision_fkey" FOREIGN KEY ("document_id","desired_document_revision_id") REFERENCES "document_revisions"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_applied_revision_fkey" FOREIGN KEY ("document_id","applied_document_revision_id") REFERENCES "document_revisions"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_provider_scope_fkey" FOREIGN KEY ("account_id","provider_scope_id") REFERENCES "provider_scopes"("account_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_changelog" ADD CONSTRAINT "document_changelog_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_changelog" ADD CONSTRAINT "document_changelog_document_id_documents_id_fkey" FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_changelog" ADD CONSTRAINT "document_changelog_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_changelog" ADD CONSTRAINT "document_changelog_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_changelog" ADD CONSTRAINT "document_changelog_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_kinds" ADD CONSTRAINT "document_kinds_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_observations" ADD CONSTRAINT "document_observations_mapped_user_id_users_id_fkey" FOREIGN KEY ("mapped_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_observations" ADD CONSTRAINT "document_observations_project_binding_fkey" FOREIGN KEY ("project_id","binding_id","document_id") REFERENCES "document_bindings"("project_id","id","document_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_observations" ADD CONSTRAINT "document_observations_revision_fkey" FOREIGN KEY ("document_id","document_revision_id") REFERENCES "document_revisions"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_proposals" ADD CONSTRAINT "document_proposals_created_by_agent_id_agents_id_fkey" FOREIGN KEY ("created_by_agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_proposals" ADD CONSTRAINT "document_proposals_decided_by_user_id_users_id_fkey" FOREIGN KEY ("decided_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_proposals" ADD CONSTRAINT "document_proposals_account_document_project_fkey" FOREIGN KEY ("account_id","document_project_id") REFERENCES "projects"("account_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_proposals" ADD CONSTRAINT "document_proposals_account_task_project_fkey" FOREIGN KEY ("account_id","task_project_id") REFERENCES "projects"("account_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_proposals" ADD CONSTRAINT "document_proposals_document_fkey" FOREIGN KEY ("document_project_id","document_id") REFERENCES "documents"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_proposals" ADD CONSTRAINT "document_proposals_task_fkey" FOREIGN KEY ("task_project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_proposals" ADD CONSTRAINT "document_proposals_base_revision_fkey" FOREIGN KEY ("document_id","base_revision_id") REFERENCES "document_revisions"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_proposals" ADD CONSTRAINT "document_proposals_applied_revision_fkey" FOREIGN KEY ("document_id","applied_revision_id") REFERENCES "document_revisions"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_proposals" ADD CONSTRAINT "document_proposals_parent_fkey" FOREIGN KEY ("document_id","parent_proposal_id") REFERENCES "document_proposals"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_proposals" ADD CONSTRAINT "document_proposals_root_fkey" FOREIGN KEY ("document_id","root_proposal_id") REFERENCES "document_proposals"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_proposals" ADD CONSTRAINT "document_proposals_base_proposal_fkey" FOREIGN KEY ("document_id","base_proposal_id") REFERENCES "document_proposals"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_revisions" ADD CONSTRAINT "document_revisions_actor_user_id_users_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_revisions" ADD CONSTRAINT "document_revisions_actor_agent_id_agents_id_fkey" FOREIGN KEY ("actor_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_revisions" ADD CONSTRAINT "document_revisions_acting_task_id_tasks_id_fkey" FOREIGN KEY ("acting_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_revisions" ADD CONSTRAINT "document_revisions_project_document_fkey" FOREIGN KEY ("project_id","document_id") REFERENCES "documents"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_manager_task_id_tasks_id_fkey" FOREIGN KEY ("manager_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_source_task_id_tasks_id_fkey" FOREIGN KEY ("source_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_released_by_user_id_users_id_fkey" FOREIGN KEY ("released_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_created_by_agent_id_agents_id_fkey" FOREIGN KEY ("created_by_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_updated_by_agent_id_agents_id_fkey" FOREIGN KEY ("updated_by_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_project_kind_fkey" FOREIGN KEY ("project_id","kind") REFERENCES "document_kinds"("project_id","name") ON DELETE RESTRICT ON UPDATE CASCADE;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_channel_id_task_channels_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "task_channels"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_previous_lifecycle_event_fkey" FOREIGN KEY ("lifecycle_subject_kind","lifecycle_task_id","previous_lifecycle_event_id") REFERENCES "events"("lifecycle_subject_kind","lifecycle_task_id","id");--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_previous_agent_lifecycle_event_fkey" FOREIGN KEY ("lifecycle_agent_id","previous_lifecycle_event_id") REFERENCES "events"("lifecycle_agent_id","id");--> statement-breakpoint
ALTER TABLE "external_failure_blocked_work" ADD CONSTRAINT "external_failure_blocked_work_fuQFQ7ANNxFz_fkey" FOREIGN KEY ("cause_id") REFERENCES "external_failure_causes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "external_failure_blocked_work" ADD CONSTRAINT "external_failure_blocked_work_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "external_failure_blocked_work" ADD CONSTRAINT "external_failure_blocked_work_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "external_failure_causes" ADD CONSTRAINT "external_failure_causes_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "external_failure_causes" ADD CONSTRAINT "external_failure_causes_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "external_failure_causes" ADD CONSTRAINT "external_failure_causes_dMyYZ3OdKuKs_fkey" FOREIGN KEY ("integration_id") REFERENCES "account_integrations"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "external_failure_credential_epochs" ADD CONSTRAINT "external_failure_credential_epochs_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "external_identities" ADD CONSTRAINT "external_identities_mapped_by_user_id_users_id_fkey" FOREIGN KEY ("mapped_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "external_identities" ADD CONSTRAINT "external_identities_account_member_fkey" FOREIGN KEY ("account_id","user_id") REFERENCES "members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "external_identity_claims" ADD CONSTRAINT "external_identity_claims_consumed_by_user_id_users_id_fkey" FOREIGN KEY ("consumed_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "external_identity_claims" ADD CONSTRAINT "external_identity_claims_account_integration_fkey" FOREIGN KEY ("account_id","account_integration_id") REFERENCES "account_integrations"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "finding_decisions" ADD CONSTRAINT "finding_decisions_actor_user_id_users_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "finding_decisions" ADD CONSTRAINT "finding_decisions_actor_agent_id_agents_id_fkey" FOREIGN KEY ("actor_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "finding_decisions" ADD CONSTRAINT "finding_decisions_finding_project_fkey" FOREIGN KEY ("finding_id","project_id") REFERENCES "validation_findings"("id","project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "forge_channel_comments" ADD CONSTRAINT "forge_channel_comments_channel_id_task_channels_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "task_channels"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "forge_channel_comments" ADD CONSTRAINT "forge_channel_comments_outbox_op_id_integration_outbox_id_fkey" FOREIGN KEY ("outbox_op_id") REFERENCES "integration_outbox"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "forge_ci_head_states" ADD CONSTRAINT "forge_ci_head_states_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "forge_ci_head_states" ADD CONSTRAINT "forge_ci_head_states_sw8TvFhzuPFB_fkey" FOREIGN KEY ("outcome_delivery_id") REFERENCES "integration_inbox_deliveries"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "forge_identity_prompts" ADD CONSTRAINT "forge_identity_prompts_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "forge_identity_prompts" ADD CONSTRAINT "forge_identity_prompts_outbox_op_id_integration_outbox_id_fkey" FOREIGN KEY ("outbox_op_id") REFERENCES "integration_outbox"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "forge_posting_identities" ADD CONSTRAINT "forge_posting_identities_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "forge_self_operations" ADD CONSTRAINT "forge_self_operations_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "forge_self_operations" ADD CONSTRAINT "forge_self_operations_push_request_id_git_push_requests_id_fkey" FOREIGN KEY ("push_request_id") REFERENCES "git_push_requests"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "forge_self_operations" ADD CONSTRAINT "forge_self_operations_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "forge_tag_confirmations" ADD CONSTRAINT "forge_tag_confirmations_inbox_id_integration_inbox_id_fkey" FOREIGN KEY ("inbox_id") REFERENCES "integration_inbox"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "forge_tag_confirmations" ADD CONSTRAINT "forge_tag_confirmations_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "forge_tag_confirmations" ADD CONSTRAINT "forge_tag_confirmations_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "fork_spawn_attempts" ADD CONSTRAINT "fork_spawn_attempts_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "fork_spawn_attempts" ADD CONSTRAINT "fork_spawn_attempts_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD CONSTRAINT "git_push_requests_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD CONSTRAINT "git_push_requests_owner_effect_id_task_effects_id_fkey" FOREIGN KEY ("owner_effect_id") REFERENCES "task_effects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD CONSTRAINT "git_push_requests_actor_user_id_users_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD CONSTRAINT "git_push_requests_6G51NYwJ07U2_fkey" FOREIGN KEY ("credential_reissue_of") REFERENCES "git_push_requests"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "git_review_requests" ADD CONSTRAINT "git_review_requests_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "github_app_install_states" ADD CONSTRAINT "github_app_install_states_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "github_app_install_states" ADD CONSTRAINT "github_app_install_states_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "gitlab_instance_id_reservations" ADD CONSTRAINT "gitlab_instance_id_reservations_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "goal_child_branch_heads" ADD CONSTRAINT "goal_child_branch_heads_coordinator_agent_id_agents_id_fkey" FOREIGN KEY ("coordinator_agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "goal_child_branch_heads" ADD CONSTRAINT "goal_child_branch_heads_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "goal_document_heads" ADD CONSTRAINT "goal_document_heads_goal_task_id_tasks_id_fkey" FOREIGN KEY ("goal_task_id") REFERENCES "tasks"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "goal_document_heads" ADD CONSTRAINT "goal_document_heads_document_fkey" FOREIGN KEY ("document_project_id","document_id") REFERENCES "documents"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "goal_document_heads" ADD CONSTRAINT "goal_document_heads_proposal_fkey" FOREIGN KEY ("document_id","proposal_id") REFERENCES "document_proposals"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "hard_deletion_outcomes" ADD CONSTRAINT "hard_deletion_outcomes_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "hard_deletion_outcomes" ADD CONSTRAINT "hard_deletion_outcomes_requested_by_user_id_users_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "hard_deletion_requests" ADD CONSTRAINT "hard_deletion_requests_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "hard_deletion_requests" ADD CONSTRAINT "hard_deletion_requests_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "hard_deletion_requests" ADD CONSTRAINT "hard_deletion_requests_requested_by_user_id_users_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "images" ADD CONSTRAINT "images_blob_id_file_blobs_id_fkey" FOREIGN KEY ("blob_id") REFERENCES "file_blobs"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "images" ADD CONSTRAINT "images_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "images" ADD CONSTRAINT "images_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "images" ADD CONSTRAINT "images_role_id_roles_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "images" ADD CONSTRAINT "images_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_action_receipt_steps" ADD CONSTRAINT "integration_action_receipt_steps_receipt_fkey" FOREIGN KEY ("project_id","receipt_id") REFERENCES "integration_action_receipts"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_action_receipt_steps" ADD CONSTRAINT "integration_action_receipt_steps_observation_fkey" FOREIGN KEY ("project_id","read_back_observation_id") REFERENCES "document_observations"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_action_receipt_steps" ADD CONSTRAINT "integration_action_receipt_steps_planned_observation_fkey" FOREIGN KEY ("project_id","planned_observation_id") REFERENCES "document_observations"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_authorizing_user_id_users_id_fkey" FOREIGN KEY ("authorizing_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_authorizing_agent_id_agents_id_fkey" FOREIGN KEY ("authorizing_agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_project_integration_fkey" FOREIGN KEY ("account_id","project_id","account_integration_id","project_integration_id") REFERENCES "project_integrations"("account_id","project_id","account_integration_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_document_binding_fkey" FOREIGN KEY ("project_id","document_binding_id") REFERENCES "document_bindings"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_account_acting_project_fkey" FOREIGN KEY ("account_id","acting_task_project_id") REFERENCES "projects"("account_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_acting_task_fkey" FOREIGN KEY ("acting_task_project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_observation_fkey" FOREIGN KEY ("project_id","resulting_observation_id") REFERENCES "document_observations"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_provider_scope_fkey" FOREIGN KEY ("account_id","provider_scope_id") REFERENCES "provider_scopes"("account_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_scope_entity_fkey" FOREIGN KEY ("provider_scope_id","integration_entity_id") REFERENCES "integration_entities"("provider_scope_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_change_events" ADD CONSTRAINT "integration_change_events_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_channel_context" ADD CONSTRAINT "integration_channel_context_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_channel_context" ADD CONSTRAINT "integration_channel_context_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_channel_context" ADD CONSTRAINT "integration_channel_context_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_channel_context" ADD CONSTRAINT "integration_channel_context_ex94VpYxurqV_fkey" FOREIGN KEY ("task_channel_id") REFERENCES "task_channels"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_channel_context" ADD CONSTRAINT "integration_channel_context_H5vqJJ0xgbyn_fkey" FOREIGN KEY ("source_inbox_id") REFERENCES "integration_inbox"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_connection_defaults" ADD CONSTRAINT "integration_connection_defaults_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_connection_defaults" ADD CONSTRAINT "integration_connection_defaults_JiQIlqjVUIB9_fkey" FOREIGN KEY ("default_project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_delivery_attachments" ADD CONSTRAINT "integration_delivery_attachments_WdFBLxZan36g_fkey" FOREIGN KEY ("delivery_id") REFERENCES "integration_inbox_deliveries"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_delivery_failures" ADD CONSTRAINT "integration_delivery_failures_cMonANsVbPNo_fkey" FOREIGN KEY ("outbox_id") REFERENCES "integration_outbox"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_delivery_failures" ADD CONSTRAINT "integration_delivery_failures_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_disclosure_grants" ADD CONSTRAINT "integration_disclosure_grants_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_disclosure_grants" ADD CONSTRAINT "integration_disclosure_grants_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_disclosure_grants" ADD CONSTRAINT "integration_disclosure_grants_owner_user_id_users_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_disclosure_grants" ADD CONSTRAINT "integration_disclosure_grants_xTGe6cuXWR2d_fkey" FOREIGN KEY ("source_channel_id") REFERENCES "task_channels"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_entities" ADD CONSTRAINT "integration_entities_provenance_integration_fkey" FOREIGN KEY ("account_integration_id") REFERENCES "account_integrations"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_entities" ADD CONSTRAINT "integration_entities_provider_scope_fkey" FOREIGN KEY ("account_id","provider_scope_id") REFERENCES "provider_scopes"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_inbox" ADD CONSTRAINT "integration_inbox_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_inbox" ADD CONSTRAINT "integration_inbox_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_inbox" ADD CONSTRAINT "integration_inbox_3dTEDE9ibiOo_fkey" FOREIGN KEY ("target_subscription_id") REFERENCES "project_subscriptions"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_inbox_id_integration_inbox_id_fkey" FOREIGN KEY ("inbox_id") REFERENCES "integration_inbox"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_create_project_id_projects_id_fkey" FOREIGN KEY ("create_project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_HF5ihmPzUatC_fkey" FOREIGN KEY ("destination_project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_bbfiQFVgJFWU_fkey" FOREIGN KEY ("receipt_id") REFERENCES "integration_receipts"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_NWgS3DhAUbfu_fkey" FOREIGN KEY ("failure_owner_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_lbmKhMULLpWt_fkey" FOREIGN KEY ("selected_subscription_id") REFERENCES "project_subscriptions"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_wEXJ2isYPy51_fkey" FOREIGN KEY ("canonical_delivery_id") REFERENCES "integration_inbox_deliveries"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_liKhb4jXpS14_fkey" FOREIGN KEY ("decision_group_id") REFERENCES "integration_inbox_deliveries"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_K6vjZoVIOzUs_fkey" FOREIGN KEY ("repeat_counted_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_s03WI9sznKiS_fkey" FOREIGN KEY ("identity_group_id") REFERENCES "integration_inbox_deliveries"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_ffOvASKaXQZR_fkey" FOREIGN KEY ("selected_loop_id") REFERENCES "project_loops"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_ZDUrAZqjN9Co_fkey" FOREIGN KEY ("selected_revision_id") REFERENCES "project_loop_revisions"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_G3TNSj90IHoT_fkey" FOREIGN KEY ("events_loop_id") REFERENCES "project_loops"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_deliveries_wake_bot_entity_fkey" FOREIGN KEY ("wake_bot_entity_id") REFERENCES "account_integration_entities"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_deliveries_wake_bot_sponsor_fkey" FOREIGN KEY ("wake_bot_sponsor_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_loop_seed_demands" ADD CONSTRAINT "integration_loop_seed_demands_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_loop_seed_states" ADD CONSTRAINT "integration_loop_seed_states_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_oauth_tokens" ADD CONSTRAINT "integration_oauth_tokens_integration_fkey" FOREIGN KEY ("account_id","provider","account_integration_id") REFERENCES "account_integrations"("account_id","provider","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_outbox" ADD CONSTRAINT "integration_outbox_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_outbox" ADD CONSTRAINT "integration_outbox_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_outbox" ADD CONSTRAINT "integration_outbox_principal_user_id_users_id_fkey" FOREIGN KEY ("principal_user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_outbox" ADD CONSTRAINT "integration_outbox_PnU5elanwH7w_fkey" FOREIGN KEY ("identity_hold_id") REFERENCES "integration_inbox_deliveries"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_outbox" ADD CONSTRAINT "integration_outbox_PFOMD98qhxsi_fkey" FOREIGN KEY ("user_notice_id") REFERENCES "integration_user_notices"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_outbox" ADD CONSTRAINT "integration_outbox_bwM46DYI6Gaa_fkey" FOREIGN KEY ("disclosure_grant_id") REFERENCES "integration_disclosure_grants"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_outbox" ADD CONSTRAINT "integration_outbox_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_outbox" ADD CONSTRAINT "integration_outbox_vJRjiX0kzYey_fkey" FOREIGN KEY ("delivery_id") REFERENCES "integration_inbox_deliveries"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_outbox" ADD CONSTRAINT "integration_outbox_channel_id_task_channels_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "task_channels"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_outbox" ADD CONSTRAINT "integration_outbox_root_claim_id_task_subscriptions_id_fkey" FOREIGN KEY ("root_claim_id") REFERENCES "task_subscriptions"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_outbox" ADD CONSTRAINT "integration_outbox_depends_on_op_id_integration_outbox_id_fkey" FOREIGN KEY ("depends_on_op_id") REFERENCES "integration_outbox"("id");--> statement-breakpoint
ALTER TABLE "integration_provider_health" ADD CONSTRAINT "integration_provider_health_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_receipts" ADD CONSTRAINT "integration_receipts_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_receipts" ADD CONSTRAINT "integration_receipts_owner_task_id_tasks_id_fkey" FOREIGN KEY ("owner_task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_subjects" ADD CONSTRAINT "integration_subjects_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_subjects" ADD CONSTRAINT "integration_subjects_fHdZxjTut9Wf_fkey" FOREIGN KEY ("canonical_delivery_id") REFERENCES "integration_inbox_deliveries"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_subjects" ADD CONSTRAINT "integration_subjects_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_user_notices" ADD CONSTRAINT "integration_user_notices_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_user_notices" ADD CONSTRAINT "integration_user_notices_principal_user_id_users_id_fkey" FOREIGN KEY ("principal_user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_user_notices" ADD CONSTRAINT "integration_user_notices_source_task_id_tasks_id_fkey" FOREIGN KEY ("source_task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_user_notices" ADD CONSTRAINT "integration_user_notices_nJVcwKSH14vL_fkey" FOREIGN KEY ("source_channel_id") REFERENCES "task_channels"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_user_notices" ADD CONSTRAINT "integration_user_notices_source_project_id_projects_id_fkey" FOREIGN KEY ("source_project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_organization_id_accounts_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_inviter_id_users_id_fkey" FOREIGN KEY ("inviter_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "kbs_account_creations" ADD CONSTRAINT "kbs_account_creations_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mcp_config_deliveries" ADD CONSTRAINT "mcp_config_deliveries_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mcp_oauth_pending" ADD CONSTRAINT "mcp_oauth_pending_initiator_user_id_users_id_fkey" FOREIGN KEY ("initiator_user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mcp_oauth_pending" ADD CONSTRAINT "mcp_oauth_pending_initiator_session_id_sessions_id_fkey" FOREIGN KEY ("initiator_session_id") REFERENCES "sessions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mcp_oauth_pending" ADD CONSTRAINT "mcp_oauth_pending_integration_fkey" FOREIGN KEY ("account_id","account_integration_id") REFERENCES "account_integrations"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "members" ADD CONSTRAINT "members_organization_id_accounts_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "members" ADD CONSTRAINT "members_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_kind_id_memory_kinds_id_fkey" FOREIGN KEY ("kind_id") REFERENCES "memory_kinds"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_created_by_agent_id_agents_id_fkey" FOREIGN KEY ("created_by_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "memory_calls" ADD CONSTRAINT "memory_calls_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_changelog" ADD CONSTRAINT "memory_changelog_memory_id_memories_id_fkey" FOREIGN KEY ("memory_id") REFERENCES "memories"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "memory_changelog" ADD CONSTRAINT "memory_changelog_stage_id_memory_stages_id_fkey" FOREIGN KEY ("stage_id") REFERENCES "memory_stages"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "memory_changelog" ADD CONSTRAINT "memory_changelog_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "memory_changelog" ADD CONSTRAINT "memory_changelog_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "memory_chunk_neighbors" ADD CONSTRAINT "memory_chunk_neighbors_chunk_id_memory_chunks_id_fkey" FOREIGN KEY ("chunk_id") REFERENCES "memory_chunks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_chunk_neighbors" ADD CONSTRAINT "memory_chunk_neighbors_neighbor_chunk_id_memory_chunks_id_fkey" FOREIGN KEY ("neighbor_chunk_id") REFERENCES "memory_chunks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_chunks" ADD CONSTRAINT "memory_chunks_memory_id_memories_id_fkey" FOREIGN KEY ("memory_id") REFERENCES "memories"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_connections" ADD CONSTRAINT "memory_connections_from_memory_memories_id_fkey" FOREIGN KEY ("from_memory") REFERENCES "memories"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_connections" ADD CONSTRAINT "memory_connections_to_memory_memories_id_fkey" FOREIGN KEY ("to_memory") REFERENCES "memories"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_graph_dirty" ADD CONSTRAINT "memory_graph_dirty_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_graph_work" ADD CONSTRAINT "memory_graph_work_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_kinds" ADD CONSTRAINT "memory_kinds_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_stage_chunks" ADD CONSTRAINT "memory_stage_chunks_stage_id_memory_stages_id_fkey" FOREIGN KEY ("stage_id") REFERENCES "memory_stages"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_stage_contributions" ADD CONSTRAINT "memory_stage_contributions_goal_stage_id_memory_stages_id_fkey" FOREIGN KEY ("goal_stage_id") REFERENCES "memory_stages"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_stage_contributions" ADD CONSTRAINT "memory_stage_contributions_CcSLgxjZGcBC_fkey" FOREIGN KEY ("origin_stage_id") REFERENCES "memory_stages"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_stage_contributions" ADD CONSTRAINT "memory_stage_contributions_origin_task_id_tasks_id_fkey" FOREIGN KEY ("origin_task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_stages" ADD CONSTRAINT "memory_stages_owner_task_id_tasks_id_fkey" FOREIGN KEY ("owner_task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_stages" ADD CONSTRAINT "memory_stages_memory_id_memories_id_fkey" FOREIGN KEY ("memory_id") REFERENCES "memories"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "memory_stages" ADD CONSTRAINT "memory_stages_base_stage_id_memory_stages_id_fkey" FOREIGN KEY ("base_stage_id") REFERENCES "memory_stages"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "memory_stages" ADD CONSTRAINT "memory_stages_base_kind_id_memory_kinds_id_fkey" FOREIGN KEY ("base_kind_id") REFERENCES "memory_kinds"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "memory_stages" ADD CONSTRAINT "memory_stages_kind_id_memory_kinds_id_fkey" FOREIGN KEY ("kind_id") REFERENCES "memory_kinds"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "notice_dismissals" ADD CONSTRAINT "notice_dismissals_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "onboarding_progress" ADD CONSTRAINT "onboarding_progress_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "onboarding_progress" ADD CONSTRAINT "onboarding_progress_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "onboarding_progress" ADD CONSTRAINT "onboarding_progress_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "owner_notification_intents" ADD CONSTRAINT "owner_notification_intents_QwRAPdXEzoKO_fkey" FOREIGN KEY ("decision_id") REFERENCES "finding_decisions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "owner_notification_intents" ADD CONSTRAINT "owner_notification_intents_project_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "owner_notification_intents" ADD CONSTRAINT "owner_notification_intents_finding_project_fkey" FOREIGN KEY ("finding_id","project_id") REFERENCES "validation_findings"("id","project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD CONSTRAINT "pending_agent_inputs_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD CONSTRAINT "pending_agent_inputs_target_agent_id_agents_id_fkey" FOREIGN KEY ("target_agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD CONSTRAINT "pending_agent_inputs_source_child_task_id_tasks_id_fkey" FOREIGN KEY ("source_child_task_id") REFERENCES "tasks"("id");--> statement-breakpoint
ALTER TABLE "plans" ADD CONSTRAINT "plans_task_cycle_fkey" FOREIGN KEY ("task_id","cycle") REFERENCES "task_plan_cycle_claims"("task_id","cycle") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "poll_guardrail_episodes" ADD CONSTRAINT "poll_guardrail_episodes_task_agent_fkey" FOREIGN KEY ("task_id","agent_id") REFERENCES "agents"("task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pr_reconciles" ADD CONSTRAINT "pr_reconciles_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pr_reconciles" ADD CONSTRAINT "pr_reconciles_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "presented_artifact_failures" ADD CONSTRAINT "presented_artifact_failures_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "presented_artifact_failures" ADD CONSTRAINT "presented_artifact_failures_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_branch_rules" ADD CONSTRAINT "project_branch_rules_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_command_guardrails" ADD CONSTRAINT "project_command_guardrails_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD CONSTRAINT "project_hook_cleanups_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD CONSTRAINT "project_hook_cleanups_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD CONSTRAINT "project_hook_cleanups_8m5np634Oeds_fkey" FOREIGN KEY ("deletion_request_id") REFERENCES "hard_deletion_requests"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_hook_reconciles" ADD CONSTRAINT "project_hook_reconciles_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD CONSTRAINT "project_integrations_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD CONSTRAINT "project_integrations_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD CONSTRAINT "project_integrations_account_integration_fkey" FOREIGN KEY ("account_id","account_integration_id") REFERENCES "account_integrations"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD CONSTRAINT "project_integrations_account_project_fkey" FOREIGN KEY ("account_id","project_id") REFERENCES "projects"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD CONSTRAINT "project_integrations_project_workflow_fkey" FOREIGN KEY ("project_id","workflow_id") REFERENCES "workflows"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_links" ADD CONSTRAINT "project_links_source_account_fkey" FOREIGN KEY ("account_id","source_project_id") REFERENCES "projects"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_links" ADD CONSTRAINT "project_links_target_account_fkey" FOREIGN KEY ("account_id","target_project_id") REFERENCES "projects"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_loop_revisions" ADD CONSTRAINT "project_loop_revisions_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "project_loop_revisions" ADD CONSTRAINT "project_loop_revisions_roN4I65haNO0_fkey" FOREIGN KEY ("loop_id") REFERENCES "project_loops"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_loop_revisions" ADD CONSTRAINT "project_loop_revisions_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_loop_revisions" ADD CONSTRAINT "project_loop_revisions_workflow_id_workflows_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_loop_revisions" ADD CONSTRAINT "project_loop_revisions_run_as_user_id_users_id_fkey" FOREIGN KEY ("run_as_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_loop_revisions" ADD CONSTRAINT "project_loop_revisions_label_id_task_labels_id_fkey" FOREIGN KEY ("label_id") REFERENCES "task_labels"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_loop_revisions" ADD CONSTRAINT "project_loop_revisions_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_loops" ADD CONSTRAINT "project_loops_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_loops" ADD CONSTRAINT "project_loops_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_loops" ADD CONSTRAINT "project_loops_PUAw68Z14svf_fkey" FOREIGN KEY ("current_revision_id") REFERENCES "project_loop_revisions"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_loops" ADD CONSTRAINT "project_loops_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_members" ADD CONSTRAINT "project_members_account_project_fkey" FOREIGN KEY ("account_id","project_id") REFERENCES "projects"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_members" ADD CONSTRAINT "project_members_account_member_fkey" FOREIGN KEY ("account_id","user_id") REFERENCES "members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_models" ADD CONSTRAINT "project_models_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_quota_policy_work" ADD CONSTRAINT "project_quota_policy_work_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_routing_keys" ADD CONSTRAINT "project_routing_keys_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_routing_keys" ADD CONSTRAINT "project_routing_keys_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_subscriptions" ADD CONSTRAINT "project_subscriptions_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_subscriptions" ADD CONSTRAINT "project_subscriptions_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_subscriptions" ADD CONSTRAINT "project_subscriptions_loop_id_project_loops_id_fkey" FOREIGN KEY ("loop_id") REFERENCES "project_loops"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_task_card_counters" ADD CONSTRAINT "project_task_card_counters_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_wake_bots" ADD CONSTRAINT "project_wake_bots_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_wake_bots" ADD CONSTRAINT "project_wake_bots_entity_fkey" FOREIGN KEY ("entity_id") REFERENCES "account_integration_entities"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_webhook_destinations" ADD CONSTRAINT "project_webhook_destinations_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_webhook_destinations" ADD CONSTRAINT "project_webhook_destinations_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_webhook_destinations" ADD CONSTRAINT "project_webhook_destinations_created_by_user_id_users_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "project_webhook_reconciles" ADD CONSTRAINT "project_webhook_reconciles_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" ADD CONSTRAINT "project_webhook_registrations_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_event_receipts" ADD CONSTRAINT "provider_event_receipts_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "provider_event_receipts" ADD CONSTRAINT "provider_event_receipts_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_event_receipts" ADD CONSTRAINT "provider_event_receipts_publication_fkey" FOREIGN KEY ("project_id","task_id","result_publication_id") REFERENCES "result_attempt_publications"("project_id","task_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "provider_event_receipts" ADD CONSTRAINT "provider_event_receipts_ingress_event_fkey" FOREIGN KEY ("ingress_lifecycle_subject_kind","task_id","ingress_lifecycle_event_id") REFERENCES "events"("lifecycle_subject_kind","lifecycle_task_id","id");--> statement-breakpoint
ALTER TABLE "provider_scopes" ADD CONSTRAINT "provider_scopes_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "result_attempt_member_approvals" ADD CONSTRAINT "result_attempt_member_approvals_parent_task_id_tasks_id_fkey" FOREIGN KEY ("parent_task_id") REFERENCES "tasks"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_attempt_member_approvals" ADD CONSTRAINT "result_attempt_member_approvals_actor_user_id_users_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_attempt_member_approvals" ADD CONSTRAINT "result_attempt_member_approvals_attempt_fkey" FOREIGN KEY ("project_id","task_id","result_id","attempt_id") REFERENCES "result_attempts"("project_id","task_id","result_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_attempt_publications" ADD CONSTRAINT "result_attempt_publications_attempt_fkey" FOREIGN KEY ("project_id","task_id","result_id","attempt_id") REFERENCES "result_attempts"("project_id","task_id","result_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_attempt_publications" ADD CONSTRAINT "result_attempt_publications_primary_item_fkey" FOREIGN KEY ("attempt_id","primary_item_id") REFERENCES "result_items"("attempt_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_attempts" ADD CONSTRAINT "result_attempts_coordinator_agent_id_agents_id_fkey" FOREIGN KEY ("coordinator_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "result_attempts" ADD CONSTRAINT "result_attempts_project_task_result_fkey" FOREIGN KEY ("project_id","task_id","result_id","cycle") REFERENCES "task_results"("project_id","task_id","id","cycle") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_input_invalidation_intents" ADD CONSTRAINT "result_input_invalidation_intents_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "result_input_invalidation_intents" ADD CONSTRAINT "result_input_invalidation_intents_document_id_documents_id_fkey" FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "result_input_invalidation_intents" ADD CONSTRAINT "result_input_invalidation_intents_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_project_attempt_fkey" FOREIGN KEY ("project_id","attempt_id") REFERENCES "result_attempts"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_snapshot_task_fkey" FOREIGN KEY ("project_id","snapshot_source_task_id") REFERENCES "tasks"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_document_revision_fkey" FOREIGN KEY ("document_id","document_revision_id") REFERENCES "document_revisions"("document_id","id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_base_document_revision_fkey" FOREIGN KEY ("base_document_revision_id") REFERENCES "document_revisions"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_document_proposal_fkey" FOREIGN KEY ("document_id","document_proposal_id") REFERENCES "document_proposals"("document_id","id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_provider_observation_fkey" FOREIGN KEY ("document_id","provider_observation_id") REFERENCES "document_observations"("document_id","id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_artifact_fkey" FOREIGN KEY ("artifact_task_id","artifact_id") REFERENCES "artifacts"("task_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_artifact_task_fkey" FOREIGN KEY ("project_id","artifact_task_id") REFERENCES "tasks"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_direct_task_fkey" FOREIGN KEY ("project_id","direct_task_id") REFERENCES "tasks"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_accepted_result_state_fkey" FOREIGN KEY ("project_id","accepted_result_id","accepted_result_state") REFERENCES "task_results"("project_id","id","state") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_action_receipt_fkey" FOREIGN KEY ("project_id","action_receipt_id") REFERENCES "integration_action_receipts"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_member_merge_commands" ADD CONSTRAINT "result_member_merge_commands_actor_user_id_users_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_member_merge_commands" ADD CONSTRAINT "result_member_merge_commands_review_id_result_reviews_id_fkey" FOREIGN KEY ("review_id") REFERENCES "result_reviews"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_member_merge_commands" ADD CONSTRAINT "result_member_merge_commands_attempt_fkey" FOREIGN KEY ("project_id","task_id","result_id","attempt_id") REFERENCES "result_attempts"("project_id","task_id","result_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_member_merge_commands" ADD CONSTRAINT "result_member_merge_commands_publication_fkey" FOREIGN KEY ("project_id","task_id","result_publication_id") REFERENCES "result_attempt_publications"("project_id","task_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_actor_user_id_users_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_goalie_agent_id_agents_id_fkey" FOREIGN KEY ("goalie_agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_attempt_fkey" FOREIGN KEY ("project_id","task_id","result_id","attempt_id") REFERENCES "result_attempts"("project_id","task_id","result_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_item_fkey" FOREIGN KEY ("attempt_id","item_id") REFERENCES "result_items"("attempt_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_action_event_fkey" FOREIGN KEY ("task_id","action_event_id") REFERENCES "events"("lifecycle_task_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_provider_observation_fkey" FOREIGN KEY ("provider_observation_id") REFERENCES "document_observations"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_publication_fkey" FOREIGN KEY ("project_id","task_id","result_id","attempt_id","item_id","result_publication_id") REFERENCES "result_attempt_publications"("project_id","task_id","result_id","attempt_id","primary_item_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_provider_event_receipt_fkey" FOREIGN KEY ("project_id","task_id","result_publication_id","provider_event_kind","provider_event_receipt_id") REFERENCES "provider_event_receipts"("project_id","task_id","result_publication_id","event_kind","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_owning_goal_task_fkey" FOREIGN KEY ("project_id","owning_goal_task_id") REFERENCES "tasks"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_validation_links" ADD CONSTRAINT "result_validation_links_attempt_fkey" FOREIGN KEY ("project_id","task_id","result_id","attempt_id") REFERENCES "result_attempts"("project_id","task_id","result_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_validation_links" ADD CONSTRAINT "result_validation_links_validation_fkey" FOREIGN KEY ("validation_task_id","validation_id") REFERENCES "validations"("task_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "roles" ADD CONSTRAINT "roles_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "roles" ADD CONSTRAINT "roles_scope_project_id_projects_id_fkey" FOREIGN KEY ("scope_project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "runtime_authority_gates" ADD CONSTRAINT "runtime_authority_gates_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runtime_launch_keys" ADD CONSTRAINT "runtime_launch_keys_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runtime_signal_receipt_retention" ADD CONSTRAINT "runtime_signal_receipt_retention_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runtime_signal_receipts" ADD CONSTRAINT "runtime_signal_receipts_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runtime_signal_rejections" ADD CONSTRAINT "runtime_signal_rejections_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runtime_state_stream_cursors" ADD CONSTRAINT "runtime_state_stream_cursors_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runtime_toolchains" ADD CONSTRAINT "runtime_toolchains_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runtimes" ADD CONSTRAINT "runtimes_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runtimes" ADD CONSTRAINT "runtimes_assignee_user_id_users_id_fkey" FOREIGN KEY ("assignee_user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "scheduler_service_wakeups" ADD CONSTRAINT "scheduler_service_wakeups_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "scheduler_wakeups" ADD CONSTRAINT "scheduler_wakeups_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "secrets" ADD CONSTRAINT "secrets_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "secrets" ADD CONSTRAINT "secrets_kid_account_keys_id_fkey" FOREIGN KEY ("kid") REFERENCES "account_keys"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "session_exports" ADD CONSTRAINT "session_exports_blob_id_file_blobs_id_fkey" FOREIGN KEY ("blob_id") REFERENCES "file_blobs"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_active_organization_id_accounts_id_fkey" FOREIGN KEY ("active_organization_id") REFERENCES "accounts"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_breakout_intents" ADD CONSTRAINT "slack_breakout_intents_offer_id_slack_channel_offers_id_fkey" FOREIGN KEY ("offer_id") REFERENCES "slack_channel_offers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_breakout_intents" ADD CONSTRAINT "slack_breakout_intents_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_breakout_intents" ADD CONSTRAINT "slack_breakout_intents_owner_user_id_users_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_breakout_intents" ADD CONSTRAINT "slack_breakout_intents_channel_id_task_channels_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "task_channels"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_breakout_intents" ADD CONSTRAINT "slack_breakout_intents_outbox_id_integration_outbox_id_fkey" FOREIGN KEY ("outbox_id") REFERENCES "integration_outbox"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_canvas_binding_state" ADD CONSTRAINT "slack_canvas_binding_state_binding_fkey" FOREIGN KEY ("project_id","binding_id") REFERENCES "document_bindings"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_canvas_publish_requests" ADD CONSTRAINT "slack_canvas_publish_requests_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_channel_offers" ADD CONSTRAINT "slack_channel_offers_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_channel_offers" ADD CONSTRAINT "slack_channel_offers_source_channel_id_task_channels_id_fkey" FOREIGN KEY ("source_channel_id") REFERENCES "task_channels"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_channel_offers" ADD CONSTRAINT "slack_channel_offers_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_channel_offers" ADD CONSTRAINT "slack_channel_offers_owner_user_id_users_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_channel_offers" ADD CONSTRAINT "slack_channel_offers_outbox_id_integration_outbox_id_fkey" FOREIGN KEY ("outbox_id") REFERENCES "integration_outbox"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_channel_offers" ADD CONSTRAINT "slack_channel_offers_bxAM74W7wQ36_fkey" FOREIGN KEY ("grant_id") REFERENCES "integration_disclosure_grants"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_dm_chooser_choices" ADD CONSTRAINT "slack_dm_chooser_choices_iPhr0GReQ8c9_fkey" FOREIGN KEY ("projection_id") REFERENCES "slack_dm_chooser_projections"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_dm_chooser_projections" ADD CONSTRAINT "slack_dm_chooser_projections_lkkCQbMdk0DC_fkey" FOREIGN KEY ("root_delivery_id") REFERENCES "integration_inbox_deliveries"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_dm_chooser_projections" ADD CONSTRAINT "slack_dm_chooser_projections_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_dm_chooser_projections" ADD CONSTRAINT "slack_dm_chooser_projections_yPilA2FMXvf2_fkey" FOREIGN KEY ("installation_id") REFERENCES "account_integrations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_dm_chooser_projections" ADD CONSTRAINT "slack_dm_chooser_projections_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_dm_chooser_projections" ADD CONSTRAINT "slack_dm_chooser_projections_gtfZuMeNetKZ_fkey" FOREIGN KEY ("create_op_id") REFERENCES "integration_outbox"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_dm_chooser_projections" ADD CONSTRAINT "slack_dm_chooser_projections_UGnGj3FB9vPb_fkey" FOREIGN KEY ("last_op_id") REFERENCES "integration_outbox"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_dm_chooser_projections" ADD CONSTRAINT "slack_dm_chooser_projections_dY5Tfups3N4O_fkey" FOREIGN KEY ("quote_create_op_id") REFERENCES "integration_outbox"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_dm_chooser_projections" ADD CONSTRAINT "slack_dm_chooser_projections_53QeCVPP4bAm_fkey" FOREIGN KEY ("quote_last_op_id") REFERENCES "integration_outbox"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_dm_title_projections" ADD CONSTRAINT "slack_dm_title_projections_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_dm_title_projections" ADD CONSTRAINT "slack_dm_title_projections_HNbrmOudpoI7_fkey" FOREIGN KEY ("installation_id") REFERENCES "account_integrations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_handoff_card_renders" ADD CONSTRAINT "slack_handoff_card_renders_op_id_integration_outbox_id_fkey" FOREIGN KEY ("op_id") REFERENCES "integration_outbox"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_handoff_card_renders" ADD CONSTRAINT "slack_handoff_card_renders_card_id_slack_handoff_cards_id_fkey" FOREIGN KEY ("card_id") REFERENCES "slack_handoff_cards"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_handoff_cards" ADD CONSTRAINT "slack_handoff_cards_handoff_id_task_handoffs_id_fkey" FOREIGN KEY ("handoff_id") REFERENCES "task_handoffs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_handoff_cards" ADD CONSTRAINT "slack_handoff_cards_channel_id_task_channels_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "task_channels"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_installation_secrets" ADD CONSTRAINT "slack_installation_secrets_default_project_id_projects_id_fkey" FOREIGN KEY ("default_project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_installation_secrets" ADD CONSTRAINT "slack_installation_secrets_integration_fkey" FOREIGN KEY ("account_id","provider","account_integration_id") REFERENCES "account_integrations"("account_id","provider","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_project_binding_settings" ADD CONSTRAINT "slack_project_binding_settings_integration_fkey" FOREIGN KEY ("project_id","project_integration_id") REFERENCES "project_integrations"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_result_card_projections" ADD CONSTRAINT "slack_result_card_projections_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_result_card_projections" ADD CONSTRAINT "slack_result_card_projections_Rl97DDMKBaPN_fkey" FOREIGN KEY ("attempt_id") REFERENCES "result_attempts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_result_card_projections" ADD CONSTRAINT "slack_result_card_projections_channel_id_task_channels_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "task_channels"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_result_card_projections" ADD CONSTRAINT "slack_result_card_projections_rlZ7FRrvOKyy_fkey" FOREIGN KEY ("disclosure_grant_id") REFERENCES "integration_disclosure_grants"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "slack_result_card_projections" ADD CONSTRAINT "slack_result_card_projections_46INf412h4tQ_fkey" FOREIGN KEY ("create_op_id") REFERENCES "integration_outbox"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_result_card_projections" ADD CONSTRAINT "slack_result_card_projections_rkiodXVI1Q46_fkey" FOREIGN KEY ("last_op_id") REFERENCES "integration_outbox"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_result_card_renders" ADD CONSTRAINT "slack_result_card_renders_op_id_integration_outbox_id_fkey" FOREIGN KEY ("op_id") REFERENCES "integration_outbox"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_result_card_renders" ADD CONSTRAINT "slack_result_card_renders_O560kiuBCwdS_fkey" FOREIGN KEY ("projection_id") REFERENCES "slack_result_card_projections"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_review_capabilities" ADD CONSTRAINT "slack_review_capabilities_1zN0vv6NRk6N_fkey" FOREIGN KEY ("projection_id") REFERENCES "slack_result_card_projections"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_review_capabilities" ADD CONSTRAINT "slack_review_capabilities_installation_fkey" FOREIGN KEY ("account_id","account_integration_id") REFERENCES "account_integrations"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_review_capabilities" ADD CONSTRAINT "slack_review_capabilities_binding_fkey" FOREIGN KEY ("project_id","project_integration_id") REFERENCES "project_integrations"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_review_capabilities" ADD CONSTRAINT "slack_review_capabilities_member_fkey" FOREIGN KEY ("account_id","user_id") REFERENCES "members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_review_capabilities" ADD CONSTRAINT "slack_review_capabilities_attempt_fkey" FOREIGN KEY ("project_id","attempt_id") REFERENCES "result_attempts"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_summary_drafts" ADD CONSTRAINT "slack_summary_drafts_offer_id_slack_channel_offers_id_fkey" FOREIGN KEY ("offer_id") REFERENCES "slack_channel_offers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_unfurl_projections" ADD CONSTRAINT "slack_unfurl_projections_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_unfurl_projections" ADD CONSTRAINT "slack_unfurl_projections_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_unfurl_projections" ADD CONSTRAINT "slack_unfurl_projections_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_unfurl_projections" ADD CONSTRAINT "slack_unfurl_projections_jmQ86AL0jXev_fkey" FOREIGN KEY ("account_integration_id") REFERENCES "account_integrations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_unfurl_projections" ADD CONSTRAINT "slack_unfurl_projections_xcP4Wk4WRbP4_fkey" FOREIGN KEY ("grant_id") REFERENCES "integration_disclosure_grants"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "spawn_credential_witnesses" ADD CONSTRAINT "spawn_credential_witnesses_effect_id_task_effects_id_fkey" FOREIGN KEY ("effect_id") REFERENCES "task_effects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "spawn_credential_witnesses" ADD CONSTRAINT "spawn_credential_witnesses_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "spawn_credential_witnesses" ADD CONSTRAINT "spawn_credential_witnesses_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_agent_pause_scopes" ADD CONSTRAINT "task_agent_pause_scopes_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_agent_pause_scopes" ADD CONSTRAINT "task_agent_pause_scopes_pause_event_id_events_id_fkey" FOREIGN KEY ("pause_event_id") REFERENCES "events"("id");--> statement-breakpoint
ALTER TABLE "task_agent_pause_scopes" ADD CONSTRAINT "task_agent_pause_scopes_EbNDTmBslIpV_fkey" FOREIGN KEY ("resume_owner_id") REFERENCES "task_agent_resume_owners"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_agent_resume_owners" ADD CONSTRAINT "task_agent_resume_owners_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_agent_resume_owners" ADD CONSTRAINT "task_agent_resume_owners_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_agent_resume_owners" ADD CONSTRAINT "task_agent_resume_owners_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_bot_wakes" ADD CONSTRAINT "task_bot_wakes_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_bot_wakes" ADD CONSTRAINT "task_bot_wakes_entity_id_account_integration_entities_id_fkey" FOREIGN KEY ("entity_id") REFERENCES "account_integration_entities"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_bot_wakes" ADD CONSTRAINT "task_bot_wakes_delivery_id_integration_inbox_deliveries_id_fkey" FOREIGN KEY ("delivery_id") REFERENCES "integration_inbox_deliveries"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_channels" ADD CONSTRAINT "task_channels_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_channels" ADD CONSTRAINT "task_channels_attached_by_user_id_users_id_fkey" FOREIGN KEY ("attached_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_channels" ADD CONSTRAINT "task_channels_recipient_agent_id_agents_id_fkey" FOREIGN KEY ("recipient_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_channels" ADD CONSTRAINT "task_channels_owner_user_id_users_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_channels" ADD CONSTRAINT "task_channels_0kLrF7nQ5TMX_fkey" FOREIGN KEY ("loop_revision_id") REFERENCES "project_loop_revisions"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_child_admissions" ADD CONSTRAINT "task_child_admissions_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_child_admissions" ADD CONSTRAINT "task_child_admissions_parent_task_id_tasks_id_fkey" FOREIGN KEY ("parent_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_child_admissions" ADD CONSTRAINT "task_child_admissions_child_task_id_tasks_id_fkey" FOREIGN KEY ("child_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_child_admissions" ADD CONSTRAINT "task_child_admissions_source_project_id_projects_id_fkey" FOREIGN KEY ("source_project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_child_admissions" ADD CONSTRAINT "task_child_admissions_target_project_id_projects_id_fkey" FOREIGN KEY ("target_project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD CONSTRAINT "task_document_attachments_granted_by_user_id_users_id_fkey" FOREIGN KEY ("granted_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD CONSTRAINT "task_document_attachments_granted_by_agent_id_agents_id_fkey" FOREIGN KEY ("granted_by_agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD CONSTRAINT "task_document_attachments_revoked_by_user_id_users_id_fkey" FOREIGN KEY ("revoked_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD CONSTRAINT "task_document_attachments_revoked_by_agent_id_agents_id_fkey" FOREIGN KEY ("revoked_by_agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD CONSTRAINT "task_document_attachments_account_document_project_fkey" FOREIGN KEY ("account_id","document_project_id") REFERENCES "projects"("account_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD CONSTRAINT "task_document_attachments_account_task_project_fkey" FOREIGN KEY ("account_id","task_project_id") REFERENCES "projects"("account_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD CONSTRAINT "task_document_attachments_document_fkey" FOREIGN KEY ("document_project_id","document_id") REFERENCES "documents"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD CONSTRAINT "task_document_attachments_task_fkey" FOREIGN KEY ("task_project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD CONSTRAINT "task_document_attachments_revision_fkey" FOREIGN KEY ("document_id","consumed_revision_id") REFERENCES "document_revisions"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD CONSTRAINT "task_document_attachments_first_consumed_revision_fkey" FOREIGN KEY ("document_id","first_consumed_revision_id") REFERENCES "document_revisions"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_dormant_episode_owners" ADD CONSTRAINT "task_dormant_episode_owners_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_dormant_episode_owners" ADD CONSTRAINT "task_dormant_episode_owners_event_fkey" FOREIGN KEY ("task_id","dormant_event_id") REFERENCES "events"("lifecycle_task_id","id");--> statement-breakpoint
ALTER TABLE "task_effect_origins" ADD CONSTRAINT "task_effect_origins_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_effects" ADD CONSTRAINT "task_effects_result_document_review_id_result_reviews_id_fkey" FOREIGN KEY ("result_document_review_id") REFERENCES "result_reviews"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_effects" ADD CONSTRAINT "task_effects_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_followup_cycle_owners" ADD CONSTRAINT "task_followup_cycle_owners_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_followup_cycle_owners" ADD CONSTRAINT "task_followup_cycle_owners_task_agent_fkey" FOREIGN KEY ("task_id","agent_id") REFERENCES "agents"("task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_followup_cycle_owners" ADD CONSTRAINT "task_followup_cycle_owners_closed_event_fkey" FOREIGN KEY ("task_id","closed_event_id") REFERENCES "events"("lifecycle_task_id","id");--> statement-breakpoint
ALTER TABLE "task_followup_cycle_owners" ADD CONSTRAINT "task_followup_cycle_owners_reopened_event_fkey" FOREIGN KEY ("task_id","reopened_event_id") REFERENCES "events"("lifecycle_task_id","id");--> statement-breakpoint
ALTER TABLE "task_handoffs" ADD CONSTRAINT "task_handoffs_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_handoffs" ADD CONSTRAINT "task_handoffs_source_project_id_projects_id_fkey" FOREIGN KEY ("source_project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_handoffs" ADD CONSTRAINT "task_handoffs_target_project_id_projects_id_fkey" FOREIGN KEY ("target_project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_handoffs" ADD CONSTRAINT "task_handoffs_source_task_id_tasks_id_fkey" FOREIGN KEY ("source_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_handoffs" ADD CONSTRAINT "task_handoffs_target_task_id_tasks_id_fkey" FOREIGN KEY ("target_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_handoffs" ADD CONSTRAINT "task_handoffs_source_coordinator_agent_id_agents_id_fkey" FOREIGN KEY ("source_coordinator_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_handoffs" ADD CONSTRAINT "task_handoffs_reopen_owner_agent_id_agents_id_fkey" FOREIGN KEY ("reopen_owner_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_input_mailbox" ADD CONSTRAINT "task_input_mailbox_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_labels" ADD CONSTRAINT "task_labels_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_participants" ADD CONSTRAINT "task_participants_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_participants" ADD CONSTRAINT "task_participants_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_pause_fork_cancellations" ADD CONSTRAINT "task_pause_fork_cancellations_pause_event_id_events_id_fkey" FOREIGN KEY ("pause_event_id") REFERENCES "events"("id");--> statement-breakpoint
ALTER TABLE "task_pause_fork_cancellations" ADD CONSTRAINT "task_pause_fork_cancellations_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_pause_fork_cancellations" ADD CONSTRAINT "task_pause_fork_cancellations_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_plan_cycle_claims" ADD CONSTRAINT "task_plan_cycle_claims_project_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_results" ADD CONSTRAINT "task_results_project_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_results" ADD CONSTRAINT "task_results_current_attempt_fkey" FOREIGN KEY ("project_id","task_id","id","cycle","current_attempt_id") REFERENCES "result_attempts"("project_id","task_id","result_id","cycle","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_retention_claims" ADD CONSTRAINT "task_retention_claims_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_retention_claims" ADD CONSTRAINT "task_retention_claims_lease_owner_task_id_tasks_id_fkey" FOREIGN KEY ("lease_owner_task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_states" ADD CONSTRAINT "task_states_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_states" ADD CONSTRAINT "task_states_last_lifecycle_event_fkey" FOREIGN KEY ("last_lifecycle_subject_kind","task_id","last_lifecycle_event_id") REFERENCES "events"("lifecycle_subject_kind","lifecycle_task_id","id");--> statement-breakpoint
ALTER TABLE "task_subscriptions" ADD CONSTRAINT "task_subscriptions_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_subscriptions" ADD CONSTRAINT "task_subscriptions_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_subscriptions" ADD CONSTRAINT "task_subscriptions_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_subscriptions" ADD CONSTRAINT "task_subscriptions_wUEpOaPEur1F_fkey" FOREIGN KEY ("project_subscription_id") REFERENCES "project_subscriptions"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_subscriptions" ADD CONSTRAINT "task_subscriptions_channel_id_task_channels_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "task_channels"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_subscriptions" ADD CONSTRAINT "task_subscriptions_X84qGPHZ1Tl9_fkey" FOREIGN KEY ("loop_revision_id") REFERENCES "project_loop_revisions"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_subscriptions" ADD CONSTRAINT "task_subscriptions_loop_id_project_loops_id_fkey" FOREIGN KEY ("loop_id") REFERENCES "project_loops"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_wireframe_attachments" ADD CONSTRAINT "task_wireframe_attachments_project_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_wireframe_attachments" ADD CONSTRAINT "task_wireframe_attachments_project_wireframe_fkey" FOREIGN KEY ("project_id","wireframe_id") REFERENCES "wireframes"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_inbox_delivery_id_integration_inbox_deliveries_id_fkey" FOREIGN KEY ("inbox_delivery_id") REFERENCES "integration_inbox_deliveries"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_workflow_id_workflows_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_label_id_task_labels_id_fkey" FOREIGN KEY ("label_id") REFERENCES "task_labels"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_loop_revision_id_project_loop_revisions_id_fkey" FOREIGN KEY ("loop_revision_id") REFERENCES "project_loop_revisions"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_related_task_id_fkey" FOREIGN KEY ("related_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_goal_task_id_fkey" FOREIGN KEY ("goal_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_parent_task_id_fkey" FOREIGN KEY ("parent_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_replacement_source_attempt_fkey" FOREIGN KEY ("project_id","replacement_source_attempt_id") REFERENCES "result_attempts"("project_id","id");--> statement-breakpoint
ALTER TABLE "todos" ADD CONSTRAINT "todos_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "todos" ADD CONSTRAINT "todos_answered_by_user_id_users_id_fkey" FOREIGN KEY ("answered_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "todos" ADD CONSTRAINT "todos_created_by_agent_id_agents_id_fkey" FOREIGN KEY ("created_by_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "todos" ADD CONSTRAINT "todos_child_admission_id_task_child_admissions_id_fkey" FOREIGN KEY ("child_admission_id") REFERENCES "task_child_admissions"("id");--> statement-breakpoint
ALTER TABLE "todos" ADD CONSTRAINT "todos_target_agent_id_agents_id_fkey" FOREIGN KEY ("target_agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "todos" ADD CONSTRAINT "todos_target_user_id_users_id_fkey" FOREIGN KEY ("target_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "todos" ADD CONSTRAINT "todos_parent_todo_id_fkey" FOREIGN KEY ("parent_todo_id") REFERENCES "todos"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "todos" ADD CONSTRAINT "todos_linked_todo_id_fkey" FOREIGN KEY ("linked_todo_id") REFERENCES "todos"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_uploaded_by_users_id_fkey" FOREIGN KEY ("uploaded_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_blob_id_file_blobs_id_fkey" FOREIGN KEY ("blob_id") REFERENCES "file_blobs"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "user_api_tokens" ADD CONSTRAINT "user_api_tokens_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_api_tokens" ADD CONSTRAINT "user_api_tokens_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_api_tokens" ADD CONSTRAINT "user_api_tokens_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_api_tokens" ADD CONSTRAINT "user_api_tokens_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_notifications" ADD CONSTRAINT "user_notifications_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_notifications" ADD CONSTRAINT "user_notifications_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_notifications" ADD CONSTRAINT "user_notifications_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_project_runtime_prefs" ADD CONSTRAINT "user_project_runtime_prefs_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_project_runtime_prefs" ADD CONSTRAINT "user_project_runtime_prefs_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_push_subscriptions" ADD CONSTRAINT "user_push_subscriptions_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_sidebar_folds" ADD CONSTRAINT "user_sidebar_folds_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_sidebar_folds" ADD CONSTRAINT "user_sidebar_folds_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_task_seen" ADD CONSTRAINT "user_task_seen_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_task_seen" ADD CONSTRAINT "user_task_seen_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_task_up_next" ADD CONSTRAINT "user_task_up_next_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_task_up_next" ADD CONSTRAINT "user_task_up_next_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_task_up_next" ADD CONSTRAINT "user_task_up_next_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD CONSTRAINT "validation_findings_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD CONSTRAINT "validation_findings_validation_id_validations_id_fkey" FOREIGN KEY ("validation_id") REFERENCES "validations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD CONSTRAINT "validation_findings_Gg94WxTzzGKt_fkey" FOREIGN KEY ("supersedes_finding_id") REFERENCES "validation_findings"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD CONSTRAINT "validation_findings_RDIdWc1W56tk_fkey" FOREIGN KEY ("lineage_root_finding_id") REFERENCES "validation_findings"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD CONSTRAINT "validation_findings_reverify_validation_id_validations_id_fkey" FOREIGN KEY ("reverify_validation_id") REFERENCES "validations"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD CONSTRAINT "validation_findings_carried_to_task_id_tasks_id_fkey" FOREIGN KEY ("carried_to_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "validation_rounds" ADD CONSTRAINT "validation_rounds_project_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "validation_rounds" ADD CONSTRAINT "validation_rounds_plan_fkey" FOREIGN KEY ("task_id","plan_id") REFERENCES "plans"("task_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "validation_rounds" ADD CONSTRAINT "validation_rounds_attempt_fkey" FOREIGN KEY ("project_id","task_id","result_id","attempt_id") REFERENCES "result_attempts"("project_id","task_id","result_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_plan_id_plans_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "plans"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_round_id_validation_rounds_id_fkey" FOREIGN KEY ("round_id") REFERENCES "validation_rounds"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_validator_agent_id_agents_id_fkey" FOREIGN KEY ("validator_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_requested_role_id_roles_id_fkey" FOREIGN KEY ("requested_role_id") REFERENCES "roles"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_requested_by_agent_id_agents_id_fkey" FOREIGN KEY ("requested_by_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_requester_user_id_users_id_fkey" FOREIGN KEY ("requester_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_requester_task_id_tasks_id_fkey" FOREIGN KEY ("requester_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_project_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_attempt_fkey" FOREIGN KEY ("project_id","attempt_id") REFERENCES "result_attempts"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "webhook_effect_stages" ADD CONSTRAINT "webhook_effect_stages_effect_id_task_effects_id_fkey" FOREIGN KEY ("effect_id") REFERENCES "task_effects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "wireframe_revisions" ADD CONSTRAINT "wireframe_revisions_actor_user_id_users_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "wireframe_revisions" ADD CONSTRAINT "wireframe_revisions_actor_agent_id_agents_id_fkey" FOREIGN KEY ("actor_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "wireframe_revisions" ADD CONSTRAINT "wireframe_revisions_acting_task_id_tasks_id_fkey" FOREIGN KEY ("acting_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "wireframe_revisions" ADD CONSTRAINT "wireframe_revisions_project_wireframe_fkey" FOREIGN KEY ("project_id","wireframe_id") REFERENCES "wireframes"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "wireframe_revisions" ADD CONSTRAINT "wireframe_revisions_base_revision_fkey" FOREIGN KEY ("wireframe_id","base_revision_id") REFERENCES "wireframe_revisions"("wireframe_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "wireframes" ADD CONSTRAINT "wireframes_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "wireframes" ADD CONSTRAINT "wireframes_source_task_id_tasks_id_fkey" FOREIGN KEY ("source_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "wireframes" ADD CONSTRAINT "wireframes_created_by_user_id_users_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "wireframes" ADD CONSTRAINT "wireframes_created_by_agent_id_agents_id_fkey" FOREIGN KEY ("created_by_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "workflow_roles" ADD CONSTRAINT "workflow_roles_workflow_id_workflows_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflow_roles" ADD CONSTRAINT "workflow_roles_role_id_roles_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_coordinator_role_id_roles_id_fkey" FOREIGN KEY ("coordinator_role_id") REFERENCES "roles"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_default_validator_role_fkey" FOREIGN KEY ("id","default_validator_role_id") REFERENCES "workflow_roles"("workflow_id","role_id");--> statement-breakpoint
CREATE OR REPLACE FUNCTION unc_loop_seed_installation_semantics(
  kind text, installation jsonb, repository_id text, repository_url text
) RETURNS jsonb AS $$
  SELECT CASE WHEN installation IS NULL OR installation->>'provider' IS DISTINCT FROM kind THEN NULL ELSE
    CASE kind WHEN 'github_app' THEN jsonb_build_array(installation->'account_id', installation->'provider', installation->'external_id', installation->'access_mode', (installation->>'disabled_at' IS NOT NULL), (installation#>>'{config,suspendedAt}' IS NOT NULL), installation#>'{config,capabilities,permissions,actions}', installation#>'{config,capabilities,permissions,checks}', installation#>'{config,capabilities,permissions,contents}', installation#>'{config,capabilities,permissions,deployments}', installation#>'{config,capabilities,permissions,issues}', installation#>'{config,capabilities,permissions,pull_requests}', installation#>'{config,capabilities,permissions,statuses}', installation#>'{config,capabilities,permissions,metadata}', CASE WHEN jsonb_typeof(installation#>'{config,capabilities,events}') = 'array'
      THEN (SELECT coalesce(jsonb_agg(DISTINCT value ORDER BY value), '[]'::jsonb)
        FROM jsonb_array_elements_text(installation#>'{config,capabilities,events}')
        WHERE value IN ('issues', 'issue_comment', 'pull_request', 'pull_request_review', 'pull_request_review_comment', 'push', 'release', 'create', 'deployment', 'deployment_status', 'status', 'check_run', 'check_suite', 'workflow_job', 'workflow_run')) ELSE NULL END, (SELECT coalesce(jsonb_agg(DISTINCT jsonb_build_object('repoId', entry->'repoId', 'fullName', entry->'fullName', 'key', entry->'key') ORDER BY jsonb_build_object('repoId', entry->'repoId', 'fullName', entry->'fullName', 'key', entry->'key')), '[]'::jsonb)
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(installation->'coverage') = 'array'
          THEN installation->'coverage' ELSE '[]'::jsonb END) entry WHERE (repository_id IS NULL OR entry->>'repoId' = repository_id)))
WHEN 'gitlab_bot' THEN jsonb_build_array(installation->'account_id', installation->'provider', installation->'external_id', installation->'access_mode', (installation->>'disabled_at' IS NOT NULL), installation#>'{config,host}', installation#>'{config,botUserId}', installation#>'{config,tokenExpiresAt}', (SELECT coalesce(jsonb_agg(DISTINCT jsonb_build_object('kind', entry->'kind', 'path', entry->'path', 'accessLevel', entry->'accessLevel', 'projectId', entry->'projectId') ORDER BY jsonb_build_object('kind', entry->'kind', 'path', entry->'path', 'accessLevel', entry->'accessLevel', 'projectId', entry->'projectId')), '[]'::jsonb)
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(installation->'coverage') = 'array'
          THEN installation->'coverage' ELSE '[]'::jsonb END) entry WHERE
        repository_url IS NULL OR (entry->>'kind' = 'project' AND entry->>'path' = repository_path)
        OR (entry->>'kind' = 'group' AND starts_with(repository_path, (entry->>'path') || '/'))))
WHEN 'slack' THEN jsonb_build_array(installation->'account_id', installation->'provider', installation->'external_id', installation->'access_mode', (installation->>'disabled_at' IS NOT NULL)) ELSE NULL END END
  FROM (SELECT regexp_replace(regexp_replace(lower(repository_url), '^https?://[^/]+/', ''), '(\.git)?/*$', '') AS repository_path) path;
$$ LANGUAGE SQL IMMUTABLE;--> statement-breakpoint
CREATE OR REPLACE FUNCTION unc_dirty_loop_seed_installation(before_row jsonb, after_row jsonb) RETURNS void AS $$
DECLARE target record;
BEGIN
  -- Normalize the entire installation once: unchanged refreshes never visit targets.
  IF before_row->>'provider' IS NOT DISTINCT FROM after_row->>'provider'
    AND unc_loop_seed_installation_semantics(after_row->>'provider', before_row, NULL, NULL)
      IS NOT DISTINCT FROM unc_loop_seed_installation_semantics(after_row->>'provider', after_row, NULL, NULL)
    THEN RETURN; END IF;
  FOR target IN
    SELECT p.id AS project_id, p.forge_automation->>'provider' AS provider,
      p.forge_automation->>'connectionKey' AS connection_key,
      p.forge_automation->>'repositoryId' AS repository_id, p.repo_url
    FROM projects p WHERE p.forge_automation->>'connectionKey' IN (
      'github_app:' || (before_row->>'id'), 'github_app:' || (after_row->>'id'),
      'gitlab_bot:' || (before_row->>'id'), 'gitlab_bot:' || (after_row->>'id'))
    UNION ALL
    SELECT b.project_id, 'slack', b.account_integration_id, NULL, NULL
    FROM project_integrations b
    WHERE b.account_integration_id IN (before_row->>'id', after_row->>'id')
  LOOP
    IF unc_loop_seed_installation_semantics(
      CASE target.provider WHEN 'github' THEN 'github_app' WHEN 'gitlab' THEN 'gitlab_bot' ELSE target.provider END,
      before_row, target.repository_id, target.repo_url) IS DISTINCT FROM
      unc_loop_seed_installation_semantics(
      CASE target.provider WHEN 'github' THEN 'github_app' WHEN 'gitlab' THEN 'gitlab_bot' ELSE target.provider END,
      after_row, target.repository_id, target.repo_url) THEN
      PERFORM unc_dirty_loop_seeds(jsonb_build_object('projectId', target.project_id,
        'provider', target.provider, 'connectionKey', target.connection_key));
    END IF;
  END LOOP;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE OR REPLACE FUNCTION unc_dirty_loop_seeds(scope jsonb) RETURNS void AS $$
BEGIN
  IF scope ? 'projectId' AND scope ? 'provider' AND scope ? 'connectionKey'
    AND jsonb_build_array(scope->>'projectId', scope->>'provider', scope->>'connectionKey')::text
      = current_setting('unc.loop_seed_target', true) THEN RETURN; END IF;
  INSERT INTO integration_loop_seed_demands (project_id, provider, connection_key)
  SELECT DISTINCT t.project_id, t.provider, t.connection_key
  FROM (
    SELECT p.id AS project_id, p.account_id, p.forge_automation->>'provider' AS provider,
      p.forge_automation->>'connectionKey' AS connection_key,
      CASE WHEN p.forge_automation->>'connectionKey' LIKE 'github_app:%'
             THEN substr(p.forge_automation->>'connectionKey', 12)
           WHEN p.forge_automation->>'connectionKey' LIKE 'gitlab_bot:%'
             THEN substr(p.forge_automation->>'connectionKey', 12) END AS installation_id,
      ARRAY[p.forge_automation->>'implementWorkflowId', p.forge_automation->>'converseWorkflowId'] AS workflow_ids,
      p.forge_automation->>'runtimeId' AS runtime_id, p.forge_automation->>'runAsUserId' AS user_id
    FROM projects p WHERE p.forge_automation IS NOT NULL
    UNION ALL
    SELECT b.project_id, a.account_id, 'slack', a.id, a.id,
      ARRAY[b.workflow_id], b.runtime_id, b.created_by
    FROM project_integrations b JOIN account_integrations a ON a.id = b.account_integration_id
    WHERE a.provider = 'slack'
  ) t
  WHERE t.connection_key IS NOT NULL
    AND (NOT scope ? 'projectId' OR t.project_id = scope->>'projectId')
    AND (NOT scope ? 'accountId' OR t.account_id = scope->>'accountId')
    AND (NOT scope ? 'provider' OR t.provider = scope->>'provider')
    AND (NOT scope ? 'connectionKey' OR t.connection_key = scope->>'connectionKey')
    AND (NOT scope ? 'installationId' OR t.installation_id = scope->>'installationId')
    AND (NOT scope ? 'workflowId' OR scope->>'workflowId' = ANY(t.workflow_ids))
    AND (NOT scope ? 'runtimeId' OR t.runtime_id = scope->>'runtimeId')
    AND (NOT scope ? 'userId' OR t.user_id = scope->>'userId')
    AND jsonb_build_array(t.project_id, t.provider, t.connection_key)::text
      <> coalesce(current_setting('unc.loop_seed_target', true), '')
  ON CONFLICT (project_id, provider, connection_key, transaction_id) DO NOTHING;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE OR REPLACE FUNCTION unc_loop_seed_input_changed() RETURNS trigger AS $$
DECLARE
  before_row jsonb;
  after_row jsonb;
  input_row jsonb;
  watched text;
  changed boolean := TG_OP <> 'UPDATE';
  scope jsonb;
BEGIN
  IF TG_OP <> 'INSERT' THEN before_row := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN after_row := to_jsonb(NEW); END IF;
  IF NOT changed THEN
    FOREACH watched IN ARRAY string_to_array(TG_ARGV[0], ',') LOOP
      IF (CASE WHEN watched = 'disabled_at'
        THEN (before_row->>watched IS NULL) IS DISTINCT FROM (after_row->>watched IS NULL)
        ELSE before_row->watched IS DISTINCT FROM after_row->watched END) THEN changed := true; EXIT; END IF;
    END LOOP;
  END IF;
  IF NOT changed THEN RETURN NULL; END IF;
  IF TG_TABLE_NAME = 'account_integrations' THEN
    PERFORM unc_dirty_loop_seed_installation(before_row, after_row);
    RETURN NULL;
  END IF;
  -- Both identities matter when a binding, workflow reference or connection moves.
  FOR input_row IN SELECT DISTINCT r FROM unnest(ARRAY[before_row, after_row]) r WHERE r IS NOT NULL LOOP
    CASE TG_TABLE_NAME
      WHEN 'projects' THEN
        scope := jsonb_build_object('projectId', input_row->>'id', 'provider',
          coalesce(input_row->'forge_automation'->>'provider', input_row->>'git_provider'));
      WHEN 'project_integrations', 'account_integration_projects' THEN
        scope := jsonb_build_object('projectId', input_row->>'project_id', 'installationId', input_row->>'account_integration_id');
      WHEN 'slack_installation_secrets' THEN scope := jsonb_build_object('installationId', input_row->>'account_integration_id');
      WHEN 'integration_connection_defaults' THEN
        scope := jsonb_build_object('accountId', input_row->>'account_id', 'provider', input_row->>'provider', 'connectionKey', input_row->>'connection_key');
      WHEN 'workflows' THEN scope := jsonb_build_object('workflowId', input_row->>'id');
      WHEN 'runtimes' THEN scope := jsonb_build_object('runtimeId', input_row->>'id');
      WHEN 'members' THEN scope := jsonb_build_object('accountId', input_row->>'organization_id', 'userId', input_row->>'user_id');
      WHEN 'secrets' THEN
        IF input_row->>'scope' = 'project' AND input_row->>'name' = 'git_token' THEN
          scope := jsonb_build_object('projectId', input_row->>'scope_id', 'connectionKey', 'pat:' || (input_row->>'scope_id'));
        ELSIF input_row->>'scope' = 'account' THEN
          scope := jsonb_build_object('installationId', input_row->>'scope_id');
        ELSE CONTINUE; END IF;
      WHEN 'project_subscriptions' THEN
        scope := jsonb_build_object('projectId', input_row->>'project_id', 'provider', input_row->>'provider', 'connectionKey', input_row->>'connection_key');
      WHEN 'project_loops', 'project_loop_revisions' THEN
        FOR scope IN SELECT jsonb_build_object('projectId', s.project_id, 'provider', s.provider, 'connectionKey', s.connection_key)
          FROM project_subscriptions s WHERE s.loop_id =
            CASE WHEN TG_TABLE_NAME = 'project_loops' THEN (input_row->>'id')::uuid ELSE (input_row->>'loop_id')::uuid END
        LOOP PERFORM unc_dirty_loop_seeds(scope); END LOOP;
        CONTINUE;
      ELSE RAISE EXCEPTION 'unsupported seed input table %', TG_TABLE_NAME;
    END CASE;
    PERFORM unc_dirty_loop_seeds(scope);
  END LOOP;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON projects;--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON projects
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('repo_url,git_provider,forge_repo_id,forge_automation');--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON account_integrations;--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON account_integrations
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('account_id,provider,external_id,config,coverage,access_mode,disabled_at');--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON project_integrations;--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON project_integrations
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('account_integration_id,project_id,runtime_id,workflow_id,created_by,disabled_at');--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON account_integration_projects;--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON account_integration_projects
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('account_integration_id,project_id');--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON slack_installation_secrets;--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON slack_installation_secrets
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('bot_token_fingerprint,signing_secret_ciphertext,bot_user_id,default_project_id');--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON integration_connection_defaults;--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON integration_connection_defaults
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('account_id,provider,connection_key,default_project_id');--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON workflows;--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON workflows
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('project_id,name,coordinator_role_id,is_goal_workflow,is_collab_workflow,description,agent_overrides,deleted_at');--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON runtimes;--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON runtimes
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('name,account_id,assignee_user_id');--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON members;--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON members
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('organization_id,user_id,role');--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON secrets;--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON secrets
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('scope,scope_id,name,kid,ciphertext');--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON project_loops;--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON project_loops
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('name,enabled,priority,system_key,seed_version,seed_definition_hash,seed_enabled_override,deleted_at,current_revision_id');--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON project_loop_revisions;--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON project_loop_revisions
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('loop_id,workflow_id,runtime_id,runtime_routing,run_as_user_id,workflow_kind,config');--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON project_subscriptions;--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON project_subscriptions
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('project_id,provider,connection_key,authority_config,event_types,filter,conditions,enabled,deleted_at');--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.unc_agent_execution_status(agent_id_arg integer)
RETURNS text LANGUAGE sql STABLE
SET search_path = pg_catalog, public
AS $status$
  SELECT CASE WHEN NOT (
    (SELECT true FROM task_states required_state WHERE required_state.task_id=agents.task_id LIMIT 1) IS TRUE
    AND (SELECT true FROM (WITH RECURSIVE applicable(id) AS (
      SELECT agents.task_id::text AS id UNION SELECT task_id FROM validations WHERE validator_agent_id=agents.id
      AND status IN ('queued','running') UNION SELECT scope.task_id FROM (SELECT owner.id FROM task_agent_resume_owners owner
      WHERE owner.agent_id=agents.id OFFSET 0) owner
      CROSS JOIN LATERAL (SELECT scope.task_id FROM task_agent_pause_scopes scope
        WHERE scope.resume_owner_id=owner.id OFFSET 0) scope
    ),
    ancestry(id, parent_task_id, goal_task_id, related_task_id, promoted_to_backlog_at, kind, path) AS (
      SELECT t.id,t.parent_task_id,t.goal_task_id,t.related_task_id,t.promoted_to_backlog_at,t.kind,ARRAY[t.id]
      FROM applicable a CROSS JOIN LATERAL (
        SELECT t.id,t.parent_task_id,t.goal_task_id,t.related_task_id,t.promoted_to_backlog_at,t.kind
        FROM tasks t WHERE t.id=a.id LIMIT 1
      ) t
      UNION ALL
      SELECT p.id,p.parent_task_id,p.goal_task_id,p.related_task_id,p.promoted_to_backlog_at,p.kind,a.path || p.id
      FROM ancestry a JOIN LATERAL (
        SELECT DISTINCT id FROM unnest(ARRAY[a.parent_task_id,a.goal_task_id,a.related_task_id]) parent(id)
        WHERE id IS NOT NULL LIMIT 3
      ) parent ON NOT parent.id=ANY(a.path)
      CROSS JOIN LATERAL (
        SELECT p.id,p.parent_task_id,p.goal_task_id,p.related_task_id,p.promoted_to_backlog_at,p.kind
        FROM tasks p WHERE p.id=parent.id LIMIT 1
      ) p
      WHERE a.promoted_to_backlog_at IS NULL
        AND cardinality(a.path)<65
    ) SELECT DISTINCT a.id FROM ancestry a
      WHERE a.id IN (SELECT id FROM applicable) OR a.kind='goal') applicable
      CROSS JOIN LATERAL (SELECT 1 FROM task_states paused
        WHERE paused.task_id=applicable.id AND paused.paused_at IS NOT NULL LIMIT 1) paused
      LIMIT 1) IS NOT TRUE
  ) THEN 'paused'
    WHEN ("agents".pid IS NULL AND (
    EXISTS (SELECT 1 FROM task_effects slot_start
      WHERE slot_start.effect_kind IN ('runtime_spawn','runtime_wake')
    AND slot_start.state IN ('pending','leased') AND slot_start.dispatched_at IS NULL
    AND slot_start.task_id="agents".task_id AND slot_start.agent_id="agents".id::text AND slot_start.target=slot_start.agent_id
    AND slot_start.runtime_id="agents".runtime_id AND slot_start.execution_generation="agents".execution_generation
    AND slot_start.spawn_incarnation_id IS NOT DISTINCT FROM "agents".turn_incarnation_id
    AND "agents".pid IS NULL

        AND "agents".runtime_spawn_terminal_incarnation_id IS DISTINCT FROM "agents".turn_incarnation_id
        AND slot_start.capacity_waiting_since IS NOT NULL)
    OR EXISTS (SELECT 1 FROM fork_spawn_attempts slot_fork JOIN task_states slot_fork_state ON slot_fork_state.task_id=slot_fork.task_id
      WHERE slot_fork.task_id = "agents".task_id AND slot_fork.agent_id = "agents".id
        AND slot_fork.runtime_id = "agents".runtime_id
        AND slot_fork.generation = "agents".execution_generation
        AND slot_fork.incarnation = "agents".turn_incarnation_id
        AND slot_fork.state = 'waiting_slot' AND "agents".intentional_stop_at IS NULL
        AND slot_fork_state.phase<>'closed' AND NOT (slot_fork_state.phase='assess' AND slot_fork_state.assess_mode='dormant')))) THEN 'slot_waiting'
    ELSE 'active' END
  FROM agents WHERE agents.id = agent_id_arg
$status$;--> statement-breakpoint
CREATE STATISTICS IF NOT EXISTS task_effects_kind_state_stats (mcv) ON effect_kind, state FROM task_effects;--> statement-breakpoint
-- Fresh databases start with the due-work tables analyzed while empty, the
-- planner state the scheduler's registered query plans are verified against.
ANALYZE "account_integrations", "agents", "document_sync_drains", "events",
  "external_failure_blocked_work", "external_failure_causes", "git_push_requests",
  "integration_inbox_deliveries", "memory_calls", "owner_notification_intents",
  "poll_guardrail_episodes", "project_hook_cleanups", "project_integrations",
  "result_input_invalidation_intents", "runtimes", "scheduler_wakeups", "task_effects",
  "user_notifications", "validation_rounds";
