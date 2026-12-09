CREATE TYPE "integration_attachment_status" AS ENUM('pending', 'stored', 'failed');--> statement-breakpoint
CREATE TYPE "integration_decision" AS ENUM('created', 'followup', 'deduped', 'ignored', 'refused', 'action', 'awaiting_decision', 'awaiting_identity');--> statement-breakpoint
CREATE TYPE "integration_delivery_status" AS ENUM('pending', 'held', 'awaiting_decision', 'awaiting_identity', 'settled');--> statement-breakpoint
CREATE TYPE "integration_event_class" AS ENUM('fresh', 'input_mutation', 'capability_press', 'state_fact', 'provider_state_fact');--> statement-breakpoint
CREATE TYPE "integration_subject_handoff" AS ENUM('none', 'awaiting_original', 'awaiting_decision', 'awaiting_identity', 'awaiting_first_start', 'routed');--> statement-breakpoint
CREATE TYPE "task_channel_privacy" AS ENUM('public', 'private');--> statement-breakpoint
CREATE TYPE "task_channel_status" AS ENUM('pending', 'active', 'closed');--> statement-breakpoint
CREATE TYPE "task_source" AS ENUM('user', 'slack', 'github', 'gitlab', 'api', 'webhook', 'schedule');--> statement-breakpoint
CREATE TYPE "task_subscription_purpose" AS ENUM('continuation', 'dedupe');--> statement-breakpoint
CREATE TYPE "task_subscription_status" AS ENUM('open', 'reopenable', 'pending_root', 'closed');--> statement-breakpoint
CREATE TYPE "template_action" AS ENUM('create', 'follow_up');--> statement-breakpoint
CREATE TYPE "webhook_auth_mode" AS ENUM('static_header', 'hmac_sha256');--> statement-breakpoint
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
	"generation" integer DEFAULT 0 NOT NULL,
	"last_outcome" text,
	"last_fingerprint" text,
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
CREATE TABLE "forge_tag_confirmations" (
	"id" text PRIMARY KEY,
	"inbox_id" uuid NOT NULL,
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
CREATE TABLE "integration_channel_rebinds" (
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
CREATE TABLE "integration_inbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"provider" text NOT NULL,
	"connection_key" text NOT NULL,
	"occurrence_id" text NOT NULL,
	"payload_hash" char(64) NOT NULL,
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
	"receipt_id" uuid NOT NULL,
	"decision" "integration_decision",
	"reason" text,
	"task_id" text,
	"candidates" jsonb DEFAULT '[]' NOT NULL,
	"selected_subscription_id" uuid,
	"selected_template_id" uuid,
	"selected_revision_id" uuid,
	"subscription_snapshot" jsonb,
	"rendered_intent" jsonb,
	"subject_key" text,
	"canonical_delivery_id" uuid,
	"input_rearmed_at" timestamp with time zone,
	"applied_revision" text,
	"pending_input_id" text,
	"decision_key" text,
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
	"events_template_id" uuid,
	"decision_generation" integer DEFAULT 0 NOT NULL,
	"decision_posted_at" timestamp with time zone,
	"decision_activated_at" timestamp with time zone,
	"decision_activation" jsonb,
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
	"task_id" text,
	"delivery_id" uuid,
	"channel_id" uuid,
	"destination" jsonb NOT NULL,
	"access_revision" integer,
	"binding_revision" integer,
	"op" text NOT NULL,
	"payload" jsonb NOT NULL,
	"actor" jsonb,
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
CREATE TABLE "integration_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"provider" text NOT NULL,
	"connection_key" text NOT NULL,
	"occurrence_id" text NOT NULL,
	"payload_hash" char(64) NOT NULL,
	"subject_key" text,
	"action_key" text,
	"action_result" jsonb,
	"idempotency_scope" text,
	"idempotency_key" text,
	"decision" "integration_decision",
	"reason" text,
	"task_id" text,
	"tombstone" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "integration_receipts_idempotency_pair_check" CHECK (("idempotency_scope" IS NULL) = ("idempotency_key" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "integration_status_refreshes" (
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
CREATE TABLE "project_api_trigger_keys" (
	"subscription_id" uuid,
	"api_key_id" text,
	CONSTRAINT "project_api_trigger_keys_pkey" PRIMARY KEY("subscription_id","api_key_id")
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
CREATE TABLE "project_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"template_id" uuid NOT NULL,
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
CREATE TABLE "project_template_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"template_id" uuid NOT NULL,
	"project_id" text NOT NULL,
	"revision_number" integer NOT NULL,
	"action" "template_action" NOT NULL,
	"workflow_id" text,
	"queue_id" text,
	"run_as_user_id" text,
	"workflow_kind" text,
	"runtime_id" text,
	"label_id" text,
	"config" jsonb NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "project_template_revisions_create_setup_check" CHECK ("action" = 'follow_up' OR ("workflow_id" IS NOT NULL AND "queue_id" IS NOT NULL AND "run_as_user_id" IS NOT NULL AND "workflow_kind" IS NOT NULL)),
	CONSTRAINT "project_template_revisions_workflow_kind_check" CHECK ("workflow_kind" IS NULL OR "workflow_kind" IN ('regular', 'collab')),
	CONSTRAINT "project_template_revisions_config_action_check" CHECK ("config"->>'action' = "action"::text),
	CONSTRAINT "project_template_revisions_number_check" CHECK ("revision_number" > 0)
);
--> statement-breakpoint
CREATE TABLE "project_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"action" "template_action" NOT NULL,
	"system_key" text,
	"seed_version" integer,
	"seed_definition_hash" text,
	"seed_enabled_override" boolean,
	"deletable" boolean DEFAULT true NOT NULL,
	"deleted_at" timestamp with time zone,
	"current_revision_id" uuid,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL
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
CREATE TABLE "slack_question_card_projections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"task_id" text NOT NULL,
	"todo_id" text NOT NULL,
	"channel_id" uuid NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"queued_generation" integer DEFAULT 0 NOT NULL,
	"source_hash" text NOT NULL,
	"desired_render" jsonb NOT NULL,
	"create_op_id" uuid,
	"last_op_id" uuid,
	"message_ts" text,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "slack_question_card_generation_check" CHECK ("generation" >= 1 AND "queued_generation" >= 0 AND "queued_generation" <= "generation")
);
--> statement-breakpoint
CREATE TABLE "slack_question_card_renders" (
	"op_id" uuid PRIMARY KEY,
	"projection_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"content" jsonb NOT NULL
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
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "slack_result_card_render_generation_check" CHECK ("generation" >= 1)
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
CREATE TABLE "task_channels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"task_id" text NOT NULL,
	"template_revision_id" uuid,
	"provider" text NOT NULL,
	"kind" text NOT NULL,
	"logical_key" text NOT NULL,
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
	"lifecycle_seq" integer DEFAULT 0 NOT NULL,
	"status_snapshot" jsonb,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "task_channels_side_recipient_check" CHECK ("side" OR "recipient_agent_id" IS NULL),
	CONSTRAINT "task_channels_root_generation_check" CHECK ("root_generation" >= 0),
	CONSTRAINT "task_channels_lifecycle_seq_check" CHECK ("lifecycle_seq" >= 0)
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
CREATE TABLE "task_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"project_subscription_id" uuid,
	"template_id" uuid,
	"trigger_provider" text,
	"trigger_connection_key" text,
	"trigger_event_types" text[],
	"template_revision_id" uuid NOT NULL,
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
ALTER TABLE "events" DROP CONSTRAINT "events_conversation_ref_id_task_external_refs_id_fkey";--> statement-breakpoint
ALTER TABLE "tasks" DROP CONSTRAINT "tasks_project_integration_id_fkey";--> statement-breakpoint
ALTER TABLE "tasks" DROP CONSTRAINT "tasks_project_api_key_id_fkey";--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" DROP CONSTRAINT "dev_task_terminal_notifications_mBoG7CkvEl90_fkey";--> statement-breakpoint
ALTER TABLE "inbound_provider_message_revisions" DROP CONSTRAINT "inbound_provider_message_revisions_message_fkey";--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" DROP CONSTRAINT "inbound_provider_messages_source_ref_fkey";--> statement-breakpoint
ALTER TABLE "outbound_external_file_uploads" DROP CONSTRAINT "outbound_external_file_uploads_ref_fkey";--> statement-breakpoint
ALTER TABLE "outbound_external_messages" DROP CONSTRAINT "outbound_external_messages_ref_fkey";--> statement-breakpoint
ALTER TABLE "project_api_keys" DROP CONSTRAINT "project_api_keys_queue_id_queues_id_fkey";--> statement-breakpoint
ALTER TABLE "project_api_keys" DROP CONSTRAINT "project_api_keys_workflow_id_workflows_id_fkey";--> statement-breakpoint
ALTER TABLE "slack_event_notices" DROP CONSTRAINT "slack_event_notices_source_ref_fkey";--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" DROP CONSTRAINT "slack_pending_dm_decisions_resolved_ref_fkey";--> statement-breakpoint
ALTER TABLE "slack_pending_dm_messages" DROP CONSTRAINT "slack_pending_dm_messages_decision_fkey";--> statement-breakpoint
ALTER TABLE "slack_task_notifications" DROP CONSTRAINT "slack_task_notifications_source_ref_fkey";--> statement-breakpoint
DROP TABLE "dev_task_terminal_notifications";--> statement-breakpoint
DROP TABLE "forge_comment_commands";--> statement-breakpoint
DROP TABLE "inbound_provider_files";--> statement-breakpoint
DROP TABLE "inbound_provider_message_revisions";--> statement-breakpoint
DROP TABLE "inbound_provider_messages";--> statement-breakpoint
DROP TABLE "outbound_external_file_uploads";--> statement-breakpoint
DROP TABLE "outbound_external_messages";--> statement-breakpoint
DROP TABLE "project_webhook_events";--> statement-breakpoint
DROP TABLE "slack_event_notices";--> statement-breakpoint
DROP TABLE "slack_pending_dm_decisions";--> statement-breakpoint
DROP TABLE "slack_pending_dm_messages";--> statement-breakpoint
DROP TABLE "slack_result_cards";--> statement-breakpoint
DROP TABLE "slack_task_notifications";--> statement-breakpoint
DROP TABLE "task_external_ref_audit_facts";--> statement-breakpoint
DROP TABLE "task_external_refs";--> statement-breakpoint
DROP TABLE "task_pending_comments";--> statement-breakpoint
DROP INDEX "result_reviews_publish_to_canvas_attempt_idx";--> statement-breakpoint
DROP INDEX "tasks_unc_breakout_repair_due_at_idx";--> statement-breakpoint
DROP INDEX "tasks_unc_breakout_repair_claim_idx";--> statement-breakpoint
DROP INDEX "tasks_api_key_external_id_uidx";--> statement-breakpoint
DROP INDEX "project_api_keys_queue_id_idx";--> statement-breakpoint
DROP INDEX "project_api_keys_workflow_id_idx";--> statement-breakpoint
DROP INDEX "todos_open_slack_question_ref_uidx";--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "deletion_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "canvas_import_requests" ADD COLUMN "source_authority" jsonb;--> statement-breakpoint
ALTER TABLE "canvas_import_requests" ADD COLUMN "provider_dispatch_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "canvas_import_requests" ADD COLUMN "provider_dispatch_lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "canvas_sync_requests" ADD COLUMN "publication_request_id" uuid;--> statement-breakpoint
ALTER TABLE "canvas_sync_requests" ADD COLUMN "publication_revision_id" text;--> statement-breakpoint
ALTER TABLE "document_binding_work" ADD COLUMN "provider_dispatch_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "document_binding_work" ADD COLUMN "provider_dispatch_lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD COLUMN "provider_dispatch_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD COLUMN "provider_dispatch_lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "channel_id" uuid;--> statement-breakpoint
ALTER TABLE "external_identity_claims" ADD COLUMN "token_ciphertext" text;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD COLUMN "forge_repo_id" text;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD COLUMN "expected_remote_head_sha" text;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD COLUMN "code_target_epoch" integer;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD COLUMN "attempted_head_sha" text;--> statement-breakpoint
ALTER TABLE "integration_action_receipt_steps" ADD COLUMN "provider_dispatch_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "integration_action_receipt_steps" ADD COLUMN "provider_dispatch_lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD COLUMN "integration_delivery_id" uuid;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD COLUMN "registration_id" text;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD COLUMN "deletion_request_id" text;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD COLUMN "outcome" text;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD COLUMN "provider_dispatch_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD COLUMN "provider_dispatch_lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD COLUMN "settings_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" ADD COLUMN "purpose" text DEFAULT 'register' NOT NULL;--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" ADD COLUMN "provider_dispatch_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" ADD COLUMN "provider_dispatch_lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "result_member_merge_commands" ADD COLUMN "provider_dispatch_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "result_member_merge_commands" ADD COLUMN "provider_dispatch_lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "result_member_merge_commands" ADD COLUMN "document_publication" jsonb;--> statement-breakpoint
ALTER TABLE "result_reviews" ADD COLUMN "document_publication" jsonb;--> statement-breakpoint
ALTER TABLE "slack_review_capabilities" ADD COLUMN "projection_id" uuid;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "provider_dispatch_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "provider_dispatch_lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "source" "task_source" DEFAULT 'user'::"task_source" NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "template_revision_id" uuid;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "inbox_delivery_id" uuid;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "integration_dedupe_key" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "integration_origin_channel_key" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "automatic_result_channel_key" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "integration_provenance" jsonb;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "code_target" jsonb;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "code_target_remote_head_sha" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "code_target_adopt_from_sha" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "code_target_push_refused_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "code_target_epoch" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "coordinator_agent_override" jsonb;--> statement-breakpoint
ALTER TABLE "todos" ADD COLUMN "question_channel_id" uuid;--> statement-breakpoint
ALTER TABLE "events" DROP COLUMN "conversation_ref_id";--> statement-breakpoint
ALTER TABLE "result_member_merge_commands" DROP COLUMN "publish_to_canvas";--> statement-breakpoint
ALTER TABLE "result_reviews" DROP COLUMN "publish_to_canvas";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "unc_breakout_repair_retry_attempts";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "unc_breakout_repair_retry_first_failed_at";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "unc_breakout_repair_retry_not_before";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "unc_breakout_repair_retry_gave_up_at";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "unc_breakout_repair_retry_last_error";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "api_key_id";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "integration_id";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "repeat_count";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "repeat_unit";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "unc_breakout_repair_due_at";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "unc_breakout_repair_claim_token";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "unc_breakout_repair_claim_until";--> statement-breakpoint
ALTER TABLE "todos" DROP COLUMN "webhook_comment_ref";--> statement-breakpoint
ALTER TABLE "project_api_keys" DROP COLUMN "queue_id";--> statement-breakpoint
ALTER TABLE "project_api_keys" DROP COLUMN "workflow_id";--> statement-breakpoint
ALTER TABLE "project_api_keys" DROP COLUMN "webhook_url";--> statement-breakpoint
ALTER TABLE "project_api_keys" DROP COLUMN "webhook_auth_header";--> statement-breakpoint
ALTER TABLE "project_api_keys" DROP COLUMN "webhook_auth_value_ciphertext";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "nudge_on_ci_failure";--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "execution_policy" SET NOT NULL;--> statement-breakpoint
DROP INDEX "tasks_queue_scheduler_dispatch_idx";--> statement-breakpoint
CREATE INDEX "tasks_queue_scheduler_dispatch_idx" ON "tasks" ("queue_id","queue_position","id") WHERE "queue_position" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "code_ownership_records_lookup_idx" ON "code_ownership_records" ("account_id","host","forge_repo_id","commit_sha");--> statement-breakpoint
CREATE INDEX "events_channel_idx" ON "events" ("channel_id");--> statement-breakpoint
CREATE UNIQUE INDEX "forge_channel_comments_receipt_uidx" ON "forge_channel_comments" ("channel_id","comment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "forge_channel_comments_status_uidx" ON "forge_channel_comments" ("channel_id") WHERE "role" = 'status';--> statement-breakpoint
CREATE UNIQUE INDEX "forge_channel_comments_operation_uidx" ON "forge_channel_comments" ("outbox_op_id");--> statement-breakpoint
CREATE UNIQUE INDEX "forge_ci_head_states_identity_idx" ON "forge_ci_head_states" ("account_id","provider","host","forge_repo_id","head_sha");--> statement-breakpoint
CREATE INDEX "forge_ci_head_states_due_idx" ON "forge_ci_head_states" ("due_at") WHERE "due_at" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "forge_identity_prompts_sender_uidx" ON "forge_identity_prompts" ("account_id","host","repo_id","target_kind","number","provider_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "forge_tag_confirmations_inbox_uidx" ON "forge_tag_confirmations" ("inbox_id");--> statement-breakpoint
CREATE INDEX "forge_tag_confirmations_due_idx" ON "forge_tag_confirmations" ("due_at","id") WHERE "due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "forge_tag_confirmations_claim_idx" ON "forge_tag_confirmations" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "hard_deletion_outcomes_account_idx" ON "hard_deletion_outcomes" ("account_id");--> statement-breakpoint
CREATE INDEX "hard_deletion_requests_due_idx" ON "hard_deletion_requests" ("due_at","id") WHERE "due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "hard_deletion_requests_claim_idx" ON "hard_deletion_requests" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "hard_deletion_requests_account_idx" ON "hard_deletion_requests" ("account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_delivery_attachments_index_uidx" ON "integration_delivery_attachments" ("delivery_id","index");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_disclosure_grants_identity_uidx" ON "integration_disclosure_grants" ("task_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "integration_disclosure_grants_task_idx" ON "integration_disclosure_grants" ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_inbox_occurrence_uidx" ON "integration_inbox" ("account_id","provider","connection_key","occurrence_id");--> statement-breakpoint
CREATE INDEX "integration_inbox_subject_idx" ON "integration_inbox" ("account_id","provider","connection_key","subject_key");--> statement-breakpoint
CREATE INDEX "integration_inbox_created_idx" ON "integration_inbox" ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_inbox_deliveries_inbox_uidx" ON "integration_inbox_deliveries" ("inbox_id");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_inbox_deliveries_decision_uidx" ON "integration_inbox_deliveries" ("decision_key") WHERE ("status" = 'awaiting_decision' OR "decision_reserved") AND "decision_group_id" IS NULL AND "decision_key" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "integration_inbox_deliveries_identity_uidx" ON "integration_inbox_deliveries" ("identity_key") WHERE "identity_hold_active" AND "identity_group_id" IS NULL AND "identity_key" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "integration_inbox_deliveries_decision_sequence_uidx" ON "integration_inbox_deliveries" (coalesce("decision_group_id", "id"),"decision_generation","decision_sequence") WHERE "decision_sequence" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_decision_due_idx" ON "integration_inbox_deliveries" ("decision_due_at") WHERE "decision_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_identity_group_idx" ON "integration_inbox_deliveries" ("identity_group_id");--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_due_idx" ON "integration_inbox_deliveries" ("due_at") WHERE "due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_lease_idx" ON "integration_inbox_deliveries" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_settled_idx" ON "integration_inbox_deliveries" ("settled_at") WHERE "status" = 'settled';--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_template_idx" ON "integration_inbox_deliveries" ("selected_template_id","admitted_at");--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_candidates_idx" ON "integration_inbox_deliveries" USING gin ("candidates" jsonb_path_ops);--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_task_idx" ON "integration_inbox_deliveries" ("task_id");--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_canonical_idx" ON "integration_inbox_deliveries" ("canonical_delivery_id");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_outbox_idempotency_uidx" ON "integration_outbox" ("account_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_outbox_root_generation_uidx" ON "integration_outbox" ("channel_id","root_generation") WHERE "op" = 'create_root';--> statement-breakpoint
CREATE UNIQUE INDEX "integration_outbox_pending_converge_uidx" ON "integration_outbox" ("channel_id") WHERE "lane_role" = 'converge' AND "status" = 'pending';--> statement-breakpoint
CREATE INDEX "integration_outbox_lifecycle_idx" ON "integration_outbox" ("channel_id","lifecycle_seq") WHERE "lifecycle_seq" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_outbox_due_idx" ON "integration_outbox" ("due_at") WHERE "due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_outbox_reconcile_due_idx" ON "integration_outbox" ("reconcile_due_at") WHERE "reconcile_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_outbox_claim_expiry_idx" ON "integration_outbox" ("claim_expires_at") WHERE "claim_expires_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_outbox_reconcile_claim_expiry_idx" ON "integration_outbox" ("reconcile_claim_expires_at") WHERE "reconcile_claim_expires_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_outbox_task_created_idx" ON "integration_outbox" ("task_id","created_at");--> statement-breakpoint
CREATE INDEX "integration_outbox_destination_latest_idx" ON "integration_outbox" ("project_id",("destination"->>'logicalKey'),"created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "integration_outbox_channel_idx" ON "integration_outbox" ("channel_id");--> statement-breakpoint
CREATE INDEX "integration_outbox_delivery_idx" ON "integration_outbox" ("delivery_id");--> statement-breakpoint
CREATE INDEX "integration_outbox_dependency_idx" ON "integration_outbox" ("depends_on_op_id");--> statement-breakpoint
CREATE INDEX "integration_outbox_unresolved_idx" ON "integration_outbox" ("project_id","created_at") WHERE "status" IN ('failed', 'unconfirmed') AND "resolution" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_outbox_provider_message_idx" ON "integration_outbox" ("account_id","provider_message_id");--> statement-breakpoint
CREATE INDEX "integration_outbox_marker_idx" ON "integration_outbox" ("account_id","marker");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_receipts_occurrence_uidx" ON "integration_receipts" ("account_id","provider","connection_key","occurrence_id");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_receipts_action_uidx" ON "integration_receipts" ("action_key") WHERE "action_key" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "integration_receipts_idempotency_uidx" ON "integration_receipts" ("idempotency_scope","idempotency_key") WHERE "idempotency_scope" IS NOT NULL AND "idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_subjects_task_idx" ON "integration_subjects" ("task_id");--> statement-breakpoint
CREATE INDEX "integration_subjects_canonical_idx" ON "integration_subjects" ("canonical_delivery_id");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_user_notices_identity_uidx" ON "integration_user_notices" ("account_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "pending_agent_inputs_integration_delivery_idx" ON "pending_agent_inputs" ("integration_delivery_id");--> statement-breakpoint
CREATE INDEX "project_api_trigger_keys_key_idx" ON "project_api_trigger_keys" ("api_key_id");--> statement-breakpoint
CREATE INDEX "project_hook_cleanups_lease_idx" ON "project_hook_cleanups" ("account_id","project_id") WHERE "provider_dispatch_lease_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_routing_keys_project_idx" ON "project_routing_keys" ("project_id");--> statement-breakpoint
CREATE INDEX "project_subscriptions_schedule_due_idx" ON "project_subscriptions" ("next_fire_at") WHERE "provider" = 'schedule' AND "enabled" = true AND "next_fire_at" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "project_subscriptions_template_uidx" ON "project_subscriptions" ("template_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_subscriptions_endpoint_uidx" ON "project_subscriptions" ("endpoint_id") WHERE "endpoint_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_subscriptions_event_types_idx" ON "project_subscriptions" USING gin ("event_types");--> statement-breakpoint
CREATE INDEX "project_subscriptions_routing_idx" ON "project_subscriptions" ("account_id","provider","connection_key","routing_key");--> statement-breakpoint
CREATE UNIQUE INDEX "project_template_revisions_number_uidx" ON "project_template_revisions" ("template_id","revision_number");--> statement-breakpoint
CREATE INDEX "project_template_revisions_project_idx" ON "project_template_revisions" ("project_id");--> statement-breakpoint
CREATE INDEX "project_template_revisions_workflow_idx" ON "project_template_revisions" ("workflow_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_templates_system_key_uidx" ON "project_templates" ("project_id","system_key") WHERE "system_key" IS NOT NULL AND "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "project_templates_priority_idx" ON "project_templates" ("project_id","priority","id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_webhook_destinations_name_uidx" ON "project_webhook_destinations" ("project_id","name") WHERE "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "result_reviews_document_publication_attempt_idx" ON "result_reviews" ("attempt_id") WHERE "document_publication" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "slack_breakout_intents_offer_owner_uidx" ON "slack_breakout_intents" ("offer_id","owner_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_breakout_intents_active_owner_uidx" ON "slack_breakout_intents" ("task_id","owner_user_id") WHERE "state" = 'attached';--> statement-breakpoint
CREATE UNIQUE INDEX "slack_breakout_intents_owner_generation_uidx" ON "slack_breakout_intents" ("task_id","owner_user_id","generation");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_canvas_publication_documents_request_document_uidx" ON "slack_canvas_publication_documents" ("request_id","document_id");--> statement-breakpoint
CREATE INDEX "slack_canvas_publication_documents_document_idx" ON "slack_canvas_publication_documents" ("document_project_id","document_id","lineage_id");--> statement-breakpoint
CREATE INDEX "slack_canvas_publication_documents_owner_idx" ON "slack_canvas_publication_documents" ("account_id","actor_user_id");--> statement-breakpoint
CREATE INDEX "slack_canvas_publication_documents_host_idx" ON "slack_canvas_publication_documents" ("host_task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_canvas_publish_requests_opening_uidx" ON "slack_canvas_publish_requests" ("account_id","actor_user_id","request_nonce","selected_destination_task_channel_id");--> statement-breakpoint
CREATE INDEX "slack_canvas_publish_requests_task_idx" ON "slack_canvas_publish_requests" ("task_id","attempt_id");--> statement-breakpoint
CREATE INDEX "slack_canvas_publish_requests_owner_idx" ON "slack_canvas_publish_requests" ("account_id","actor_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_channel_offers_identity_uidx" ON "slack_channel_offers" ("task_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_dm_chooser_choice_uidx" ON "slack_dm_chooser_choices" ("projection_id","choice_key");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_dm_chooser_generation_uidx" ON "slack_dm_chooser_projections" ("root_delivery_id","generation");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_handoff_card_renders_generation_uidx" ON "slack_handoff_card_renders" ("card_id","generation");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_handoff_cards_identity_uidx" ON "slack_handoff_cards" ("handoff_id","channel_id","purpose");--> statement-breakpoint
CREATE INDEX "slack_handoff_cards_due_idx" ON "slack_handoff_cards" ("repair_due_at");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_question_card_todo_uidx" ON "slack_question_card_projections" ("todo_id");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_question_card_render_generation_uidx" ON "slack_question_card_renders" ("projection_id","generation");--> statement-breakpoint
CREATE INDEX "slack_result_card_projection_refresh_idx" ON "slack_result_card_projections" ("updated_at") WHERE "refresh_requested";--> statement-breakpoint
CREATE UNIQUE INDEX "slack_result_card_projection_identity_uidx" ON "slack_result_card_projections" ("attempt_id","channel_id","purpose");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_result_card_render_generation_uidx" ON "slack_result_card_renders" ("projection_id","generation");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_summary_drafts_offer_uidx" ON "slack_summary_drafts" ("offer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_unfurl_projections_message_url_uidx" ON "slack_unfurl_projections" ("account_integration_id","channel","message_ts","url_hash");--> statement-breakpoint
CREATE INDEX "slack_unfurl_projections_grant_idx" ON "slack_unfurl_projections" ("grant_id");--> statement-breakpoint
CREATE INDEX "slack_unfurl_projections_retention_idx" ON "slack_unfurl_projections" ("updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "task_channels_logical_key_uidx" ON "task_channels" ("task_id","logical_key");--> statement-breakpoint
CREATE UNIQUE INDEX "task_handoffs_source_key_uidx" ON "task_handoffs" ("account_id","source_task_identity","caller_key");--> statement-breakpoint
CREATE UNIQUE INDEX "task_handoffs_target_uidx" ON "task_handoffs" ("target_task_identity");--> statement-breakpoint
CREATE INDEX "task_handoffs_source_idx" ON "task_handoffs" ("source_task_id");--> statement-breakpoint
CREATE INDEX "task_handoffs_coordinator_due_idx" ON "task_handoffs" ("coordinator_next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "task_input_mailbox_delivery_uidx" ON "task_input_mailbox" ("task_id","delivery_id");--> statement-breakpoint
CREATE INDEX "task_input_mailbox_task_sequence_idx" ON "task_input_mailbox" ("task_id","sequence") WHERE "drained_at" IS NULL;--> statement-breakpoint
CREATE INDEX "task_input_mailbox_due_idx" ON "task_input_mailbox" ("due_at") WHERE "drained_at" IS NULL;--> statement-breakpoint
CREATE INDEX "task_input_mailbox_lease_idx" ON "task_input_mailbox" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_input_mailbox_delivery_idx" ON "task_input_mailbox" ("delivery_id") WHERE "drained_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "task_subscriptions_dedupe_uidx" ON "task_subscriptions" ("key_scope","key") WHERE "purpose" = 'dedupe' AND "status" = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX "task_subscriptions_continuation_uidx" ON "task_subscriptions" ("key_scope","key") WHERE "purpose" = 'continuation' AND "status" IN ('open', 'reopenable', 'pending_root');--> statement-breakpoint
CREATE INDEX "task_subscriptions_task_idx" ON "task_subscriptions" ("task_id");--> statement-breakpoint
CREATE INDEX "task_subscriptions_template_idx" ON "task_subscriptions" ("template_id");--> statement-breakpoint
CREATE INDEX "task_subscriptions_trigger_events_idx" ON "task_subscriptions" USING gin ("trigger_event_types");--> statement-breakpoint
CREATE INDEX "task_subscriptions_holder_revision_idx" ON "task_subscriptions" ("account_id","trigger_provider","trigger_connection_key","template_revision_id") WHERE "status" IN ('open', 'reopenable') AND ("key_scope" LIKE 'template:%' OR "key_scope" LIKE 'dedupe:template:%');--> statement-breakpoint
CREATE INDEX "tasks_project_source_idx" ON "tasks" ("project_id","source");--> statement-breakpoint
ALTER TABLE "code_ownership_records" ADD CONSTRAINT "code_ownership_records_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "code_ownership_records" ADD CONSTRAINT "code_ownership_records_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_channel_id_task_channels_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "task_channels"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "forge_channel_comments" ADD CONSTRAINT "forge_channel_comments_channel_id_task_channels_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "task_channels"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "forge_channel_comments" ADD CONSTRAINT "forge_channel_comments_outbox_op_id_integration_outbox_id_fkey" FOREIGN KEY ("outbox_op_id") REFERENCES "integration_outbox"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "forge_ci_head_states" ADD CONSTRAINT "forge_ci_head_states_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "forge_identity_prompts" ADD CONSTRAINT "forge_identity_prompts_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "forge_identity_prompts" ADD CONSTRAINT "forge_identity_prompts_outbox_op_id_integration_outbox_id_fkey" FOREIGN KEY ("outbox_op_id") REFERENCES "integration_outbox"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "forge_posting_identities" ADD CONSTRAINT "forge_posting_identities_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "forge_tag_confirmations" ADD CONSTRAINT "forge_tag_confirmations_inbox_id_integration_inbox_id_fkey" FOREIGN KEY ("inbox_id") REFERENCES "integration_inbox"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "forge_tag_confirmations" ADD CONSTRAINT "forge_tag_confirmations_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "forge_tag_confirmations" ADD CONSTRAINT "forge_tag_confirmations_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "hard_deletion_outcomes" ADD CONSTRAINT "hard_deletion_outcomes_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "hard_deletion_outcomes" ADD CONSTRAINT "hard_deletion_outcomes_requested_by_user_id_users_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "hard_deletion_requests" ADD CONSTRAINT "hard_deletion_requests_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "hard_deletion_requests" ADD CONSTRAINT "hard_deletion_requests_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "hard_deletion_requests" ADD CONSTRAINT "hard_deletion_requests_requested_by_user_id_users_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_connection_defaults" ADD CONSTRAINT "integration_connection_defaults_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_connection_defaults" ADD CONSTRAINT "integration_connection_defaults_JiQIlqjVUIB9_fkey" FOREIGN KEY ("default_project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_delivery_attachments" ADD CONSTRAINT "integration_delivery_attachments_WdFBLxZan36g_fkey" FOREIGN KEY ("delivery_id") REFERENCES "integration_inbox_deliveries"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_disclosure_grants" ADD CONSTRAINT "integration_disclosure_grants_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_disclosure_grants" ADD CONSTRAINT "integration_disclosure_grants_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_disclosure_grants" ADD CONSTRAINT "integration_disclosure_grants_owner_user_id_users_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_disclosure_grants" ADD CONSTRAINT "integration_disclosure_grants_xTGe6cuXWR2d_fkey" FOREIGN KEY ("source_channel_id") REFERENCES "task_channels"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_inbox" ADD CONSTRAINT "integration_inbox_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_inbox" ADD CONSTRAINT "integration_inbox_3dTEDE9ibiOo_fkey" FOREIGN KEY ("target_subscription_id") REFERENCES "project_subscriptions"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_inbox_id_integration_inbox_id_fkey" FOREIGN KEY ("inbox_id") REFERENCES "integration_inbox"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_create_project_id_projects_id_fkey" FOREIGN KEY ("create_project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_HF5ihmPzUatC_fkey" FOREIGN KEY ("destination_project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_bbfiQFVgJFWU_fkey" FOREIGN KEY ("receipt_id") REFERENCES "integration_receipts"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_lbmKhMULLpWt_fkey" FOREIGN KEY ("selected_subscription_id") REFERENCES "project_subscriptions"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_ffOvASKaXQZR_fkey" FOREIGN KEY ("selected_template_id") REFERENCES "project_templates"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_ZDUrAZqjN9Co_fkey" FOREIGN KEY ("selected_revision_id") REFERENCES "project_template_revisions"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_wEXJ2isYPy51_fkey" FOREIGN KEY ("canonical_delivery_id") REFERENCES "integration_inbox_deliveries"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_liKhb4jXpS14_fkey" FOREIGN KEY ("decision_group_id") REFERENCES "integration_inbox_deliveries"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_G3TNSj90IHoT_fkey" FOREIGN KEY ("events_template_id") REFERENCES "project_templates"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_s03WI9sznKiS_fkey" FOREIGN KEY ("identity_group_id") REFERENCES "integration_inbox_deliveries"("id") ON DELETE SET NULL;--> statement-breakpoint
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
ALTER TABLE "integration_receipts" ADD CONSTRAINT "integration_receipts_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_subjects" ADD CONSTRAINT "integration_subjects_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_subjects" ADD CONSTRAINT "integration_subjects_fHdZxjTut9Wf_fkey" FOREIGN KEY ("canonical_delivery_id") REFERENCES "integration_inbox_deliveries"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_user_notices" ADD CONSTRAINT "integration_user_notices_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_user_notices" ADD CONSTRAINT "integration_user_notices_principal_user_id_users_id_fkey" FOREIGN KEY ("principal_user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_user_notices" ADD CONSTRAINT "integration_user_notices_source_task_id_tasks_id_fkey" FOREIGN KEY ("source_task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_user_notices" ADD CONSTRAINT "integration_user_notices_nJVcwKSH14vL_fkey" FOREIGN KEY ("source_channel_id") REFERENCES "task_channels"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_user_notices" ADD CONSTRAINT "integration_user_notices_source_project_id_projects_id_fkey" FOREIGN KEY ("source_project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_api_trigger_keys" ADD CONSTRAINT "project_api_trigger_keys_9JZugjZ5VyXj_fkey" FOREIGN KEY ("subscription_id") REFERENCES "project_subscriptions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_api_trigger_keys" ADD CONSTRAINT "project_api_trigger_keys_api_key_id_project_api_keys_id_fkey" FOREIGN KEY ("api_key_id") REFERENCES "project_api_keys"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD CONSTRAINT "project_hook_cleanups_8m5np634Oeds_fkey" FOREIGN KEY ("deletion_request_id") REFERENCES "hard_deletion_requests"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_routing_keys" ADD CONSTRAINT "project_routing_keys_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_routing_keys" ADD CONSTRAINT "project_routing_keys_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_subscriptions" ADD CONSTRAINT "project_subscriptions_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_subscriptions" ADD CONSTRAINT "project_subscriptions_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_subscriptions" ADD CONSTRAINT "project_subscriptions_template_id_project_templates_id_fkey" FOREIGN KEY ("template_id") REFERENCES "project_templates"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_template_revisions" ADD CONSTRAINT "project_template_revisions_roN4I65haNO0_fkey" FOREIGN KEY ("template_id") REFERENCES "project_templates"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_template_revisions" ADD CONSTRAINT "project_template_revisions_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_template_revisions" ADD CONSTRAINT "project_template_revisions_workflow_id_workflows_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_template_revisions" ADD CONSTRAINT "project_template_revisions_queue_id_queues_id_fkey" FOREIGN KEY ("queue_id") REFERENCES "queues"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_template_revisions" ADD CONSTRAINT "project_template_revisions_run_as_user_id_users_id_fkey" FOREIGN KEY ("run_as_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_template_revisions" ADD CONSTRAINT "project_template_revisions_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_template_revisions" ADD CONSTRAINT "project_template_revisions_label_id_task_labels_id_fkey" FOREIGN KEY ("label_id") REFERENCES "task_labels"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_template_revisions" ADD CONSTRAINT "project_template_revisions_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_templates" ADD CONSTRAINT "project_templates_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_templates" ADD CONSTRAINT "project_templates_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_templates" ADD CONSTRAINT "project_templates_PUAw68Z14svf_fkey" FOREIGN KEY ("current_revision_id") REFERENCES "project_template_revisions"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_templates" ADD CONSTRAINT "project_templates_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "project_webhook_destinations" ADD CONSTRAINT "project_webhook_destinations_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_webhook_destinations" ADD CONSTRAINT "project_webhook_destinations_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_webhook_destinations" ADD CONSTRAINT "project_webhook_destinations_created_by_user_id_users_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_breakout_intents" ADD CONSTRAINT "slack_breakout_intents_offer_id_slack_channel_offers_id_fkey" FOREIGN KEY ("offer_id") REFERENCES "slack_channel_offers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_breakout_intents" ADD CONSTRAINT "slack_breakout_intents_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_breakout_intents" ADD CONSTRAINT "slack_breakout_intents_owner_user_id_users_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_breakout_intents" ADD CONSTRAINT "slack_breakout_intents_channel_id_task_channels_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "task_channels"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_breakout_intents" ADD CONSTRAINT "slack_breakout_intents_outbox_id_integration_outbox_id_fkey" FOREIGN KEY ("outbox_id") REFERENCES "integration_outbox"("id") ON DELETE SET NULL;--> statement-breakpoint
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
ALTER TABLE "slack_question_card_projections" ADD CONSTRAINT "slack_question_card_projections_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_question_card_projections" ADD CONSTRAINT "slack_question_card_projections_todo_id_todos_id_fkey" FOREIGN KEY ("todo_id") REFERENCES "todos"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_question_card_projections" ADD CONSTRAINT "slack_question_card_projections_mGkvnx41v8rC_fkey" FOREIGN KEY ("channel_id") REFERENCES "task_channels"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_question_card_projections" ADD CONSTRAINT "slack_question_card_projections_8DkucCtuWJJl_fkey" FOREIGN KEY ("create_op_id") REFERENCES "integration_outbox"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_question_card_projections" ADD CONSTRAINT "slack_question_card_projections_6D51rT9eODsf_fkey" FOREIGN KEY ("last_op_id") REFERENCES "integration_outbox"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_question_card_renders" ADD CONSTRAINT "slack_question_card_renders_op_id_integration_outbox_id_fkey" FOREIGN KEY ("op_id") REFERENCES "integration_outbox"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_question_card_renders" ADD CONSTRAINT "slack_question_card_renders_3S7vJnkpwyia_fkey" FOREIGN KEY ("projection_id") REFERENCES "slack_question_card_projections"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_result_card_projections" ADD CONSTRAINT "slack_result_card_projections_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_result_card_projections" ADD CONSTRAINT "slack_result_card_projections_Rl97DDMKBaPN_fkey" FOREIGN KEY ("attempt_id") REFERENCES "result_attempts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_result_card_projections" ADD CONSTRAINT "slack_result_card_projections_channel_id_task_channels_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "task_channels"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_result_card_projections" ADD CONSTRAINT "slack_result_card_projections_rlZ7FRrvOKyy_fkey" FOREIGN KEY ("disclosure_grant_id") REFERENCES "integration_disclosure_grants"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "slack_result_card_projections" ADD CONSTRAINT "slack_result_card_projections_46INf412h4tQ_fkey" FOREIGN KEY ("create_op_id") REFERENCES "integration_outbox"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_result_card_projections" ADD CONSTRAINT "slack_result_card_projections_rkiodXVI1Q46_fkey" FOREIGN KEY ("last_op_id") REFERENCES "integration_outbox"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_result_card_renders" ADD CONSTRAINT "slack_result_card_renders_op_id_integration_outbox_id_fkey" FOREIGN KEY ("op_id") REFERENCES "integration_outbox"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_result_card_renders" ADD CONSTRAINT "slack_result_card_renders_O560kiuBCwdS_fkey" FOREIGN KEY ("projection_id") REFERENCES "slack_result_card_projections"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_review_capabilities" ADD CONSTRAINT "slack_review_capabilities_1zN0vv6NRk6N_fkey" FOREIGN KEY ("projection_id") REFERENCES "slack_result_card_projections"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_summary_drafts" ADD CONSTRAINT "slack_summary_drafts_offer_id_slack_channel_offers_id_fkey" FOREIGN KEY ("offer_id") REFERENCES "slack_channel_offers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_unfurl_projections" ADD CONSTRAINT "slack_unfurl_projections_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_unfurl_projections" ADD CONSTRAINT "slack_unfurl_projections_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_unfurl_projections" ADD CONSTRAINT "slack_unfurl_projections_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_unfurl_projections" ADD CONSTRAINT "slack_unfurl_projections_jmQ86AL0jXev_fkey" FOREIGN KEY ("account_integration_id") REFERENCES "account_integrations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_unfurl_projections" ADD CONSTRAINT "slack_unfurl_projections_xcP4Wk4WRbP4_fkey" FOREIGN KEY ("grant_id") REFERENCES "integration_disclosure_grants"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_channels" ADD CONSTRAINT "task_channels_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_channels" ADD CONSTRAINT "task_channels_0kLrF7nQ5TMX_fkey" FOREIGN KEY ("template_revision_id") REFERENCES "project_template_revisions"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_channels" ADD CONSTRAINT "task_channels_recipient_agent_id_agents_id_fkey" FOREIGN KEY ("recipient_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_channels" ADD CONSTRAINT "task_channels_owner_user_id_users_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_handoffs" ADD CONSTRAINT "task_handoffs_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_handoffs" ADD CONSTRAINT "task_handoffs_source_project_id_projects_id_fkey" FOREIGN KEY ("source_project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_handoffs" ADD CONSTRAINT "task_handoffs_target_project_id_projects_id_fkey" FOREIGN KEY ("target_project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_handoffs" ADD CONSTRAINT "task_handoffs_source_task_id_tasks_id_fkey" FOREIGN KEY ("source_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_handoffs" ADD CONSTRAINT "task_handoffs_target_task_id_tasks_id_fkey" FOREIGN KEY ("target_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_handoffs" ADD CONSTRAINT "task_handoffs_source_coordinator_agent_id_agents_id_fkey" FOREIGN KEY ("source_coordinator_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_handoffs" ADD CONSTRAINT "task_handoffs_reopen_owner_agent_id_agents_id_fkey" FOREIGN KEY ("reopen_owner_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_input_mailbox" ADD CONSTRAINT "task_input_mailbox_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_subscriptions" ADD CONSTRAINT "task_subscriptions_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_subscriptions" ADD CONSTRAINT "task_subscriptions_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_subscriptions" ADD CONSTRAINT "task_subscriptions_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_subscriptions" ADD CONSTRAINT "task_subscriptions_wUEpOaPEur1F_fkey" FOREIGN KEY ("project_subscription_id") REFERENCES "project_subscriptions"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_subscriptions" ADD CONSTRAINT "task_subscriptions_template_id_project_templates_id_fkey" FOREIGN KEY ("template_id") REFERENCES "project_templates"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_subscriptions" ADD CONSTRAINT "task_subscriptions_X84qGPHZ1Tl9_fkey" FOREIGN KEY ("template_revision_id") REFERENCES "project_template_revisions"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_subscriptions" ADD CONSTRAINT "task_subscriptions_channel_id_task_channels_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "task_channels"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_template_revision_id_project_template_revisions_id_fkey" FOREIGN KEY ("template_revision_id") REFERENCES "project_template_revisions"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_inbox_delivery_id_integration_inbox_deliveries_id_fkey" FOREIGN KEY ("inbox_delivery_id") REFERENCES "integration_inbox_deliveries"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "todos" ADD CONSTRAINT "todos_question_channel_id_task_channels_id_fkey" FOREIGN KEY ("question_channel_id") REFERENCES "task_channels"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD CONSTRAINT "project_hook_cleanups_outcome_check" CHECK ("outcome" IS NULL OR "outcome" IN ('deleted', 'cancelled', 'gave_up'));--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" ADD CONSTRAINT "project_webhook_registrations_purpose_check" CHECK ("purpose" IN ('register', 'update'));--> statement-breakpoint
ALTER TABLE "git_push_requests" DROP CONSTRAINT "git_push_requests_error_class_check", ADD CONSTRAINT "git_push_requests_error_class_check" CHECK ("error_class" IS NULL OR ("state" = 'failed' AND "error_class" IN ('transient', 'permanent', 'conflict', 'remote_head_moved', 'credential_expired', 'credential_reissue_exhausted', 'redaction_capacity_exceeded')));--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" DROP CONSTRAINT "project_webhook_registrations_state_check", ADD CONSTRAINT "project_webhook_registrations_state_check" CHECK ("state" IN ('creating', 'ready', 'failed', 'unknown', 'retired'));--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" DROP CONSTRAINT "project_webhook_registrations_provider_check", ADD CONSTRAINT "project_webhook_registrations_provider_check" CHECK ("provider" IN ('github', 'gitlab'));--> statement-breakpoint
DROP TYPE "task_repeat_unit";