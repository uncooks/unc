ALTER TABLE "document_sync_drains" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "forge_tag_confirmations" ADD COLUMN "occurrence_key" text;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "access_projected" boolean;--> statement-breakpoint
ALTER TABLE "integration_channel_rebinds" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox" ADD COLUMN "task_id" text;--> statement-breakpoint
ALTER TABLE "integration_loop_seed_demands" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_receipts" ADD COLUMN "event_class" text;--> statement-breakpoint
ALTER TABLE "integration_receipts" ADD COLUMN "owner_task_id" text;--> statement-breakpoint
ALTER TABLE "integration_receipts" ADD COLUMN "project_api_key_id" text;--> statement-breakpoint
ALTER TABLE "integration_status_refreshes" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_subjects" ADD COLUMN "created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_canvas_binding_state" ADD COLUMN "access_grants" jsonb;--> statement-breakpoint
ALTER TABLE "slack_dm_chooser_projections" ADD COLUMN "create_marker" text;--> statement-breakpoint
ALTER TABLE "slack_dm_chooser_projections" ADD COLUMN "create_ts" text;--> statement-breakpoint
ALTER TABLE "slack_dm_chooser_projections" ADD COLUMN "quote_create_marker" text;--> statement-breakpoint
ALTER TABLE "slack_dm_chooser_projections" ADD COLUMN "quote_create_ts" text;--> statement-breakpoint
ALTER TABLE "slack_dm_chooser_projections" ADD COLUMN "quote_channel_id" text;--> statement-breakpoint
ALTER TABLE "slack_dm_chooser_projections" ADD COLUMN "quote_thread_ts" text;--> statement-breakpoint
CREATE INDEX "account_integrations_seed_slack_idx" ON "account_integrations" ("provider","id") WHERE "disabled_at" IS NULL;--> statement-breakpoint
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
CREATE INDEX "artifacts_storage_legacy_idx" ON "artifacts" ("blob_id","id") WHERE jsonb_typeof("ref_data"->'storedPath') = 'string';--> statement-breakpoint
CREATE INDEX "artifacts_forge_pr_repo_head_idx" ON "artifacts" (("ref_data"->'repository'->>'forgeRepoId'),lower("ref_data"->>'headSha'),"task_id") WHERE "type" = 'pr';--> statement-breakpoint
CREATE INDEX "canvas_sync_requests_expiry_idx" ON "canvas_sync_requests" ("created_at","id");--> statement-breakpoint
CREATE INDEX "diff_snapshots_blob_idx" ON "diff_snapshots" ("blob_id");--> statement-breakpoint
CREATE INDEX "document_binding_work_expiry_idx" ON "document_binding_work" ("created_at","id");--> statement-breakpoint
CREATE INDEX "document_binding_work_kind_due_idx" ON "document_binding_work" ("work_kind",coalesce("next_attempt_at", '-infinity'::timestamptz),"id") WHERE coalesce("last_error_code", '') NOT IN ('external_cause_blocked', 'external_unit_failed');--> statement-breakpoint
CREATE INDEX "document_binding_work_debounce_idx" ON "document_binding_work" (coalesce("written_at", '-infinity'::timestamptz)) WHERE coalesce("last_error_code", '') NOT IN ('external_cause_blocked', 'external_unit_failed');--> statement-breakpoint
CREATE INDEX "document_binding_work_max_wait_idx" ON "document_binding_work" (coalesce("dirty_since", '-infinity'::timestamptz)) WHERE coalesce("last_error_code", '') NOT IN ('external_cause_blocked', 'external_unit_failed');--> statement-breakpoint
CREATE INDEX "document_proposals_task_fk_idx" ON "document_proposals" ("task_project_id","task_id") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "document_sync_drains_expiry_idx" ON "document_sync_drains" ("created_at","document_id");--> statement-breakpoint
CREATE INDEX "email_outbox_expiry_idx" ON "email_outbox" ("created_at","id");--> statement-breakpoint
CREATE INDEX "events_task_nudge_cooldown_idx" ON "events" ("task_id",("payload"->>'kind'),"id" DESC NULLS LAST) WHERE "event_type" = 'SystemInput'
        AND "payload"->>'kind' IN ('long_idle_workers_nudge', 'stale_blocker_nudge');--> statement-breakpoint
CREATE INDEX "external_failure_blocked_work_expiry_idx" ON "external_failure_blocked_work" ("blocked_at","cause_id","work_kind","work_id") WHERE "task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "external_failure_causes_active_effect_prefix_idx" ON "external_failure_causes" ("account_id",left("work_kind", strpos("work_kind", ':'))) WHERE strpos("work_kind", ':') > 0
          AND ("first_failed_at" IS NOT NULL OR "blocked_at" IS NOT NULL OR "failure_count" > 0);--> statement-breakpoint
CREATE INDEX "file_blobs_pending_expiry_idx" ON "file_blobs" ("expires_at","id") WHERE "state" = 'pending' AND "expires_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "file_blobs_staging_expiry_idx" ON "file_blobs" ("expires_at","id") WHERE "state" = 'live' AND "kind" = 'slack-staging' AND "expires_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "finding_decisions_finding_project_fk_idx" ON "finding_decisions" ("finding_id","project_id");--> statement-breakpoint
CREATE INDEX "forge_ci_head_states_expiry_idx" ON "forge_ci_head_states" ("created_at","id");--> statement-breakpoint
CREATE INDEX "forge_ci_head_states_claim_idx" ON "forge_ci_head_states" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "forge_identity_prompts_expiry_idx" ON "forge_identity_prompts" ("created_at","id");--> statement-breakpoint
CREATE INDEX "forge_self_operations_expiry_idx" ON "forge_self_operations" ("created_at","id") WHERE "push_request_id" IS NULL;--> statement-breakpoint
CREATE INDEX "forge_tag_confirmations_inbox_idx" ON "forge_tag_confirmations" ("inbox_id") WHERE "inbox_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "forge_tag_confirmations_occurrence_uidx" ON "forge_tag_confirmations" ("account_id","occurrence_key");--> statement-breakpoint
CREATE INDEX "forge_tag_confirmations_taskless_expiry_idx" ON "forge_tag_confirmations" ("created_at","id") WHERE "task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "git_push_requests_runtime_dispatching_idx" ON "git_push_requests" ("runtime_id","task_id") WHERE "state" = 'dispatching';--> statement-breakpoint
CREATE INDEX "git_push_requests_active_deadline_idx" ON "git_push_requests" ("deadline_at","id") WHERE "state" IN ('dispatching', 'awaiting_result', 'running');--> statement-breakpoint
CREATE INDEX "github_app_installation_reconciles_expiry_idx" ON "github_app_installation_reconciles" ("created_at","installation_id");--> statement-breakpoint
CREATE INDEX "integration_action_receipt_steps_receipt_fk_idx" ON "integration_action_receipt_steps" ("project_id","receipt_id");--> statement-breakpoint
CREATE INDEX "integration_action_receipts_expiry_idx" ON "integration_action_receipts" ("created_at","id") WHERE "task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_change_events_expiry_idx" ON "integration_change_events" ("created_at","id");--> statement-breakpoint
CREATE INDEX "integration_channel_context_source_inbox_fk_idx" ON "integration_channel_context" ("source_inbox_id") WHERE "source_inbox_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_channel_rebinds_expiry_idx" ON "integration_channel_rebinds" ("created_at","binding_id");--> statement-breakpoint
CREATE INDEX "integration_channel_rebinds_worklist_idx" ON "integration_channel_rebinds" ("updated_at","binding_id");--> statement-breakpoint
CREATE INDEX "integration_delivery_attachments_storage_key_idx" ON "integration_delivery_attachments" ("storage_key") WHERE "storage_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_task_idx" ON "integration_inbox" ("task_id") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_taskless_expiry_idx" ON "integration_inbox" ("created_at","id") WHERE "task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_receipt_idx" ON "integration_inbox_deliveries" ("receipt_id") WHERE "receipt_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_decision_group_idx" ON "integration_inbox_deliveries" ("decision_group_id") WHERE "decision_group_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_decision_exhausted_idx" ON "integration_inbox_deliveries" ("id") WHERE "decision_retry_gave_up_at" IS NOT NULL AND "decision_claim_token" IS NULL AND "decision_group_id" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_decision_claim_idx" ON "integration_inbox_deliveries" ("decision_claim_until") WHERE "decision_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_exhausted_idx" ON "integration_inbox_deliveries" ("id") WHERE "status" IN ('pending', 'held', 'awaiting_decision', 'awaiting_identity')
        AND "retry_gave_up_at" IS NOT NULL AND "decision_sequence" IS NULL
        AND "claim_token" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_exhausted_lease_idx" ON "integration_inbox_deliveries" ("claim_until","id") WHERE "status" IN ('pending', 'held', 'awaiting_decision', 'awaiting_identity')
        AND "retry_gave_up_at" IS NOT NULL AND "decision_sequence" IS NULL
        AND "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_loop_seed_demands_expiry_idx" ON "integration_loop_seed_demands" ("created_at","id");--> statement-breakpoint
CREATE INDEX "integration_oauth_tokens_mcp_refresh_due_idx" ON "integration_oauth_tokens" ("refresh_lease_until","id") WHERE "provider" = 'mcp' AND "refresh_lease_id" IS NOT NULL AND "refresh_runtime_id" IS NOT NULL AND "refresh_lease_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_outbox_compaction_idx" ON "integration_outbox" ("updated_at","id") WHERE "task_id" IS NOT NULL AND ("status" IN ('sent', 'superseded') OR "resolved_at" IS NOT NULL);--> statement-breakpoint
CREATE INDEX "integration_outbox_expiry_idx" ON "integration_outbox" ("created_at","id") WHERE "task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_outbox_forge_pending_effective_due_idx" ON "integration_outbox" (greatest("due_at", coalesce("retry_after", "due_at"))) WHERE "destination"->>'provider' IN ('github', 'gitlab') AND "status" = 'pending'
        AND "due_at" IS NOT NULL AND "claim_token" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_outbox_forge_reconcile_effective_due_idx" ON "integration_outbox" (greatest("reconcile_due_at", coalesce("reconcile_retry_after", "reconcile_due_at"))) WHERE "destination"->>'provider' IN ('github', 'gitlab') AND "status" = 'unconfirmed'
        AND "resolution" IS DISTINCT FROM 'dismissed'
        AND "reconcile_due_at" IS NOT NULL AND "reconcile_claim_token" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_outbox_identity_hold_idx" ON "integration_outbox" ("identity_hold_id") WHERE "identity_hold_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_receipts_owner_task_idx" ON "integration_receipts" ("owner_task_id") WHERE "owner_task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_receipts_project_api_key_idx" ON "integration_receipts" ("project_api_key_id") WHERE "project_api_key_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_receipts_taskless_expiry_idx" ON "integration_receipts" ("created_at","id") WHERE "owner_task_id" IS NULL AND "project_api_key_id" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_status_refreshes_expiry_idx" ON "integration_status_refreshes" ("created_at","task_id");--> statement-breakpoint
CREATE INDEX "integration_status_refreshes_worklist_idx" ON "integration_status_refreshes" ("updated_at","task_id");--> statement-breakpoint
CREATE INDEX "integration_subjects_taskless_expiry_idx" ON "integration_subjects" ("created_at","account_id","provider","connection_key","subject_key") WHERE "task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_user_notices_expiry_idx" ON "integration_user_notices" ("created_at","id") WHERE "source_task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "mcp_config_deliveries_claim_idx" ON "mcp_config_deliveries" ("claim_until","agent_id") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "owner_notification_intents_finding_project_fk_idx" ON "owner_notification_intents" ("finding_id","project_id");--> statement-breakpoint
CREATE INDEX "pending_agent_inputs_target_unclaimed_idx" ON "pending_agent_inputs" ("target_agent_id","task_id") WHERE "dispatch_claimed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "pending_agent_inputs_target_lost_claim_idx" ON "pending_agent_inputs" ("target_agent_id","sent_spawn_incarnation_id","dispatch_claimed_at") WHERE "dispatch_claimed_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "pending_agent_inputs_closed_orphan_candidates_idx" ON "pending_agent_inputs" ("integration_delivery_id","task_id","id") WHERE coalesce("notification_id", '') NOT LIKE 'first-start-assignment:%';--> statement-breakpoint
CREATE INDEX "pending_input_cancellations_expiry_idx" ON "pending_input_cancellations" ("created_at","id");--> statement-breakpoint
CREATE INDEX "pending_input_cancellations_agent_idx" ON "pending_input_cancellations" ("agent_id");--> statement-breakpoint
CREATE INDEX "pending_input_cancellations_runtime_id_idx" ON "pending_input_cancellations" ("runtime_id");--> statement-breakpoint
CREATE INDEX "pending_input_cancellations_runtime_pending_idx" ON "pending_input_cancellations" ("runtime_id","next_attempt_at") WHERE "claim_token" IS NULL;--> statement-breakpoint
CREATE INDEX "pending_input_cancellations_runtime_lease_idx" ON "pending_input_cancellations" ("runtime_id","claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "poll_guardrail_episodes_task_agent_fk_idx" ON "poll_guardrail_episodes" ("task_id","agent_id");--> statement-breakpoint
CREATE INDEX "pr_reconciles_expiry_idx" ON "pr_reconciles" ("created_at","id") WHERE "task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "project_hook_cleanups_expiry_idx" ON "project_hook_cleanups" ("created_at","id");--> statement-breakpoint
CREATE INDEX "project_hook_cleanups_deletion_retry_idx" ON "project_hook_cleanups" (coalesce("retry_not_before", '-infinity'::timestamptz)) WHERE "deletion_request_id" IS NOT NULL AND "completed_at" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "project_hook_reconciles_expiry_idx" ON "project_hook_reconciles" ("created_at","project_id");--> statement-breakpoint
CREATE INDEX "project_integrations_seed_targets_idx" ON "project_integrations" ("account_integration_id","id") WHERE "disabled_at" IS NULL;--> statement-breakpoint
CREATE INDEX "project_webhook_reconciles_expiry_idx" ON "project_webhook_reconciles" ("created_at","project_id");--> statement-breakpoint
CREATE INDEX "projects_forge_seed_targets_idx" ON "projects" ("git_provider","id") WHERE "forge_automation" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "provider_event_receipts_ingress_event_fk_idx" ON "provider_event_receipts" ("ingress_lifecycle_subject_kind","task_id","ingress_lifecycle_event_id") WHERE "ingress_lifecycle_subject_kind" IS NOT NULL AND "task_id" IS NOT NULL AND "ingress_lifecycle_event_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "provider_event_receipts_taskless_expiry_idx" ON "provider_event_receipts" ("received_at","id") WHERE "task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "replica_publication_recoveries_expiry_idx" ON "replica_publication_recoveries" ("created_at","id");--> statement-breakpoint
CREATE INDEX "result_attempt_member_approvals_parent_task_fk_idx" ON "result_attempt_member_approvals" ("parent_task_id");--> statement-breakpoint
CREATE INDEX "result_attempts_released_publication_idx" ON "result_attempts" ("validation_standing","id") WHERE "state" = 'submitted';--> statement-breakpoint
CREATE INDEX "result_input_invalidation_intents_task_id_idx" ON "result_input_invalidation_intents" ("task_id") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_input_invalidation_intents_expiry_idx" ON "result_input_invalidation_intents" ("created_at","id") WHERE "task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "result_items_action_receipt_fk_idx" ON "result_items" ("project_id","action_receipt_id") WHERE "action_receipt_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_items_artifact_task_fk_idx" ON "result_items" ("project_id","artifact_task_id") WHERE "artifact_task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_items_direct_task_fk_idx" ON "result_items" ("project_id","direct_task_id") WHERE "direct_task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_reviews_action_event_fk_idx" ON "result_reviews" ("task_id","action_event_id") WHERE "action_event_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_reviews_owning_goal_task_fk_idx" ON "result_reviews" ("project_id","owning_goal_task_id") WHERE "owning_goal_task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "runtime_signal_receipts_expiry_idx" ON "runtime_signal_receipts" ("created_at","runtime_id","signal_id");--> statement-breakpoint
CREATE INDEX "runtime_signal_rejections_expiry_idx" ON "runtime_signal_rejections" ("first_rejected_at","runtime_id","signal_id");--> statement-breakpoint
CREATE INDEX "runtimes_status_account_idx" ON "runtimes" ("status","account_id");--> statement-breakpoint
CREATE INDEX "runtimes_connection_lease_expiry_idx" ON "runtimes" (coalesce("connection_lease_at", '-infinity'::timestamptz),"id") WHERE "active_connection_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "sessions_expiry_idx" ON "sessions" ("expires_at","id");--> statement-breakpoint
CREATE INDEX "slack_canvas_publication_documents_expiry_idx" ON "slack_canvas_publication_documents" ("created_at","id") WHERE "materialized_at" IS NULL;--> statement-breakpoint
CREATE INDEX "task_agent_pause_scopes_pause_event_fk_idx" ON "task_agent_pause_scopes" ("pause_event_id");--> statement-breakpoint
CREATE INDEX "task_channels_task_fk_idx" ON "task_channels" ("task_id");--> statement-breakpoint
CREATE INDEX "task_effects_open_process_loss_idx" ON "task_effects" (("process_absent_at_seq" > "dispatch_connection_seq"),"id") WHERE "state" IN ('leased', 'ambiguous') AND "attempt_state" = 'dispatched' AND "process_absent_at_seq" IS NOT NULL;--> statement-breakpoint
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
CREATE INDEX "task_effects_repair_key_idx" ON "task_effects" (("payload"->>'repairKey')) WHERE "effect_kind" = 'db_repair';--> statement-breakpoint
CREATE INDEX "task_followup_cycle_owners_closed_event_fk_idx" ON "task_followup_cycle_owners" ("task_id","closed_event_id");--> statement-breakpoint
CREATE INDEX "task_followup_cycle_owners_reopened_event_fk_idx" ON "task_followup_cycle_owners" ("task_id","reopened_event_id");--> statement-breakpoint
CREATE INDEX "task_followup_cycle_owners_task_agent_fk_idx" ON "task_followup_cycle_owners" ("task_id","agent_id");--> statement-breakpoint
CREATE INDEX "task_handoffs_notice_due_idx" ON "task_handoffs" ("notice_due_at") WHERE "notice_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_handoffs_missing_target_idx" ON "task_handoffs" ("target_task_id","id") WHERE "terminal_transition_id" IS NULL;--> statement-breakpoint
CREATE INDEX "task_handoffs_target_deleted_pending_idx" ON "task_handoffs" ("tombstone_state","id") WHERE "return_state" IN ('admitted', 'enqueued', 'removed_before_consumption') AND "notice_exemption" IS DISTINCT FROM 'target_deleted';--> statement-breakpoint
CREATE INDEX "task_input_mailbox_exhausted_idx" ON "task_input_mailbox" ("sequence") WHERE "drained_at" IS NULL AND "retry_gave_up_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_pause_fork_cancellations_agent_fk_idx" ON "task_pause_fork_cancellations" ("agent_id");--> statement-breakpoint
CREATE INDEX "task_plan_cycle_claims_project_task_fk_idx" ON "task_plan_cycle_claims" ("project_id","task_id");--> statement-breakpoint
CREATE INDEX "task_subscriptions_ordering_group_idx" ON "task_subscriptions" ("ordering_group_id") WHERE "ordering_group_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_subscriptions_closed_idx" ON "task_subscriptions" ("closed_at") WHERE "closed_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_wireframe_attachments_project_task_fk_idx" ON "task_wireframe_attachments" ("project_id","task_id");--> statement-breakpoint
CREATE INDEX "tasks_inbox_delivery_fk_idx" ON "tasks" ("inbox_delivery_id") WHERE "inbox_delivery_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_pat_host_kind_idx" ON "tasks" ("kind","id") WHERE "workflow_id" IS NULL;--> statement-breakpoint
CREATE INDEX "tasks_runtime_pin_idx" ON "tasks" ("runtime_id","id") WHERE "runtime_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_runtime_auto_start_idx" ON "tasks" ("runtime_id","id") WHERE "runtime_id" IS NOT NULL AND "auto_start_requested_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "todos_open_target_agent_idx" ON "todos" ("target_agent_id") WHERE "completed" = false;--> statement-breakpoint
CREATE INDEX "todos_open_outbound_agent_nudge_idx" ON "todos" ("created_by_agent_id") WHERE "completed" = false AND "kind" IN ('question', 'blocker', 'assignment');--> statement-breakpoint
CREATE INDEX "todos_open_parent_idx" ON "todos" ("parent_todo_id") WHERE "completed" = false;--> statement-breakpoint
CREATE INDEX "todos_open_blocker_task_target_idx" ON "todos" ("task_id","target_agent_id","created_at") WHERE "completed" = false AND "kind" = 'blocker' AND "target_type" = 'agent';--> statement-breakpoint
CREATE INDEX "uploads_storage_legacy_idx" ON "uploads" ("blob_id","id") WHERE "stored_path" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "user_notifications_expiry_idx" ON "user_notifications" ("created_at","id") WHERE "task_id" IS NULL;--> statement-breakpoint
CREATE INDEX "user_notifications_push_claim_expiry_idx" ON "user_notifications" ((CASE WHEN "state" = 'pending' THEN "push_claimed_until" END)) WHERE "push_status" = 'queued' AND "push_retry_gave_up_at" IS NULL AND "push_claim_token" IS NOT NULL
          AND ((CASE WHEN "state" = 'pending' THEN "push_claimed_until" END)) IS NOT NULL;--> statement-breakpoint
CREATE INDEX "validation_rounds_project_task_fk_idx" ON "validation_rounds" ("project_id","task_id");--> statement-breakpoint
CREATE INDEX "validations_queued_validator_idx" ON "validations" ("validator_agent_id","round_id") WHERE "status" = 'queued';--> statement-breakpoint
CREATE INDEX "validations_project_task_fk_idx" ON "validations" ("project_id","task_id");--> statement-breakpoint
CREATE INDEX "webhook_deliveries_expiry_idx" ON "webhook_deliveries" ("created_at","id");