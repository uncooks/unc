DROP INDEX "forge_tag_confirmations_inbox_uidx";--> statement-breakpoint
DROP INDEX "integration_change_events_pending_idx";--> statement-breakpoint
DROP INDEX "integration_inbox_created_idx";--> statement-breakpoint
DROP INDEX "integration_inbox_deliveries_open_idx";--> statement-breakpoint
DROP INDEX "pending_input_cancellations_runtime_due_idx";--> statement-breakpoint
ALTER TABLE "forge_tag_confirmations" ALTER COLUMN "inbox_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ALTER COLUMN "receipt_id" DROP NOT NULL;--> statement-breakpoint
DROP INDEX "account_integrations_roster_scan_due_at_idx";--> statement-breakpoint
CREATE INDEX "account_integrations_roster_scan_due_at_idx" ON "account_integrations" (greatest("roster_scan_due_at", coalesce("roster_retry_not_before", "roster_scan_due_at")),"id") WHERE "roster_scan_due_at" IS NOT NULL AND "roster_claim_token" IS NULL AND "roster_retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "account_integrations_teardown_due_idx";--> statement-breakpoint
CREATE INDEX "account_integrations_teardown_due_idx" ON "account_integrations" (greatest("teardown_next_attempt_at", coalesce("teardown_retry_not_before", "teardown_next_attempt_at")),"id") WHERE "teardown_next_attempt_at" IS NOT NULL AND "teardown_claim_token" IS NULL AND "teardown_retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "account_keys_reseal_due_idx";--> statement-breakpoint
CREATE INDEX "account_keys_reseal_due_idx" ON "account_keys" (greatest("reseal_due_at", coalesce("reseal_retry_not_before", "reseal_due_at")),"id") WHERE "reseal_due_at" IS NOT NULL AND "reseal_claim_token" IS NULL;--> statement-breakpoint
DROP INDEX "agents_stranded_repair_at_idx";--> statement-breakpoint
CREATE INDEX "agents_stranded_repair_at_idx" ON "agents" (greatest("stranded_repair_at", coalesce("stranded_repair_retry_not_before", "stranded_repair_at")),"id") WHERE "stranded_repair_at" IS NOT NULL AND "stranded_repair_claim_token" IS NULL AND "stranded_repair_retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "agents_runtime_id_idx";--> statement-breakpoint
CREATE INDEX "agents_runtime_id_idx" ON "agents" ("runtime_id","id");--> statement-breakpoint
DROP INDEX "artifacts_ci_due_idx";--> statement-breakpoint
CREATE INDEX "artifacts_ci_due_idx" ON "artifacts" (greatest("ci_next_check_at", coalesce("ci_retry_not_before", "ci_next_check_at")),"id") WHERE "ci_next_check_at" IS NOT NULL AND "ci_claim_token" IS NULL AND "ci_retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "artifacts_mergeability_due_idx";--> statement-breakpoint
CREATE INDEX "artifacts_mergeability_due_idx" ON "artifacts" (greatest("mergeability_next_check_at", coalesce("mergeability_retry_not_before", "mergeability_next_check_at")),"id") WHERE "mergeability_next_check_at" IS NOT NULL AND "mergeability_claim_token" IS NULL AND "mergeability_retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "artifacts_forge_head_sha_idx";--> statement-breakpoint
CREATE INDEX "artifacts_forge_head_sha_idx" ON "artifacts" (lower(CASE WHEN "type" = 'pr' THEN "ref_data"->>'headSha' ELSE "ref_data"->>'sha' END),("ref_data"->'repository'->>'forgeRepoId')) WHERE "type" IN ('pr', 'branch-pushed');--> statement-breakpoint
DROP INDEX "artifacts_pr_number_idx";--> statement-breakpoint
CREATE INDEX "artifacts_pr_number_idx" ON "artifacts" ("pr_number",("ref_data"->'repository'->>'forgeRepoId')) WHERE "type" = 'pr';--> statement-breakpoint
DROP INDEX "canvas_import_requests_due_idx";--> statement-breakpoint
CREATE INDEX "canvas_import_requests_due_idx" ON "canvas_import_requests" ("next_attempt_at","id") WHERE "state" = 'pending';--> statement-breakpoint
DROP INDEX "document_binding_work_due_idx";--> statement-breakpoint
CREATE INDEX "document_binding_work_due_idx" ON "document_binding_work" (coalesce("next_attempt_at", '-infinity'::timestamptz),"id") WHERE coalesce("last_error_code", '') NOT IN ('external_cause_blocked', 'external_unit_failed');--> statement-breakpoint
DROP INDEX "document_bindings_pull_lease_idx";--> statement-breakpoint
CREATE INDEX "document_bindings_pull_lease_idx" ON "document_bindings" ((CASE WHEN "state" = 'live' THEN "pull_lease_expires_at" END),"id") WHERE "pull_lease_token" IS NOT NULL AND (CASE WHEN "state" = 'live' THEN "pull_lease_expires_at" END) IS NOT NULL;--> statement-breakpoint
DROP INDEX "document_sync_drains_due_idx";--> statement-breakpoint
CREATE INDEX "document_sync_drains_due_idx" ON "document_sync_drains" (greatest("due_at", coalesce("retry_not_before", "due_at")),"document_id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "documents_released_idx";--> statement-breakpoint
CREATE INDEX "documents_released_idx" ON "documents" ("retention_state","id");--> statement-breakpoint
DROP INDEX "email_outbox_due_idx";--> statement-breakpoint
CREATE INDEX "email_outbox_due_idx" ON "email_outbox" (greatest("due_at", coalesce("retry_not_before", "due_at")),"id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "events_followup_repair_at_idx";--> statement-breakpoint
CREATE INDEX "events_followup_repair_at_idx" ON "events" (greatest("followup_repair_at", coalesce("followup_retry_not_before", "followup_repair_at")),"id") WHERE "followup_repair_at" IS NOT NULL AND "followup_repair_claim_token" IS NULL AND "followup_retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "external_failure_blocked_work_task_idx";--> statement-breakpoint
CREATE INDEX "external_failure_blocked_work_task_idx" ON "external_failure_blocked_work" ("task_id") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX "file_blobs_reference_idx";--> statement-breakpoint
CREATE INDEX "file_blobs_reference_idx" ON "file_blobs" (coalesce("reference_checked_at", '-infinity'::timestamptz),"id") WHERE "state" = 'live' AND "kind" <> 'slack-staging';--> statement-breakpoint
DROP INDEX "forge_ci_head_states_due_idx";--> statement-breakpoint
CREATE INDEX "forge_ci_head_states_due_idx" ON "forge_ci_head_states" (greatest("due_at", coalesce("retry_not_before", "due_at")),"id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "forge_ci_head_states_parked_idx";--> statement-breakpoint
CREATE INDEX "forge_ci_head_states_parked_idx" ON "forge_ci_head_states" ("account_id","id") WHERE "runtime_unplaceable_since" IS NOT NULL AND "due_at" IS NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "forge_tag_confirmations_task_id_idx";--> statement-breakpoint
CREATE INDEX "forge_tag_confirmations_task_id_idx" ON "forge_tag_confirmations" ("task_id") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX "forge_tag_confirmations_due_idx";--> statement-breakpoint
CREATE INDEX "forge_tag_confirmations_due_idx" ON "forge_tag_confirmations" (greatest("due_at", coalesce("retry_not_before", "due_at")),"id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "fork_spawn_attempts_due_idx";--> statement-breakpoint
CREATE INDEX "fork_spawn_attempts_due_idx" ON "fork_spawn_attempts" (greatest("due_at", coalesce("retry_not_before", "due_at")),"attempt_id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "github_app_installation_reconciles_due_idx";--> statement-breakpoint
CREATE INDEX "github_app_installation_reconciles_due_idx" ON "github_app_installation_reconciles" (greatest("due_at", coalesce("retry_not_before", "due_at")),"installation_id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "hard_deletion_requests_due_idx";--> statement-breakpoint
CREATE INDEX "hard_deletion_requests_due_idx" ON "hard_deletion_requests" (greatest("due_at", coalesce("retry_not_before", "due_at")),"id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL;--> statement-breakpoint
DROP INDEX "integration_inbox_deliveries_decision_due_idx";--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_decision_due_idx" ON "integration_inbox_deliveries" (greatest("decision_due_at", coalesce("decision_retry_not_before", "decision_due_at")),"id") WHERE "decision_due_at" IS NOT NULL AND "decision_claim_token" IS NULL AND "decision_retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "integration_inbox_deliveries_due_idx";--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_due_idx" ON "integration_inbox_deliveries" (greatest("due_at", coalesce("retry_not_before", "due_at")),"id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "integration_inbox_deliveries_task_idx";--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_task_idx" ON "integration_inbox_deliveries" ("task_id") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX "integration_outbox_due_idx";--> statement-breakpoint
CREATE INDEX "integration_outbox_due_idx" ON "integration_outbox" (greatest("due_at", "retry_after"),"id") WHERE "due_at" IS NOT NULL AND "status" = 'pending' AND "claim_token" IS NULL;--> statement-breakpoint
DROP INDEX "integration_outbox_reconcile_due_idx";--> statement-breakpoint
CREATE INDEX "integration_outbox_reconcile_due_idx" ON "integration_outbox" (greatest("reconcile_due_at", "reconcile_retry_after"),"id") WHERE "reconcile_due_at" IS NOT NULL AND "reconcile_claim_token" IS NULL AND "status" = 'unconfirmed' AND "resolution" IS DISTINCT FROM 'dismissed';--> statement-breakpoint
DROP INDEX "integration_outbox_claim_expiry_idx";--> statement-breakpoint
CREATE INDEX "integration_outbox_claim_expiry_idx" ON "integration_outbox" ("claim_expires_at","id") WHERE "claim_expires_at" IS NOT NULL AND "status" IN ('pending', 'sending');--> statement-breakpoint
DROP INDEX "integration_outbox_reconcile_claim_expiry_idx";--> statement-breakpoint
CREATE INDEX "integration_outbox_reconcile_claim_expiry_idx" ON "integration_outbox" ("reconcile_claim_expires_at","id") WHERE "reconcile_claim_expires_at" IS NOT NULL AND "status" = 'unconfirmed' AND "resolution" IS DISTINCT FROM 'dismissed';--> statement-breakpoint
DROP INDEX "integration_outbox_delivery_idx";--> statement-breakpoint
CREATE INDEX "integration_outbox_delivery_idx" ON "integration_outbox" ("delivery_id") WHERE "delivery_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX "integration_subjects_task_idx";--> statement-breakpoint
CREATE INDEX "integration_subjects_task_idx" ON "integration_subjects" ("task_id") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX "mcp_config_deliveries_due_idx";--> statement-breakpoint
CREATE INDEX "mcp_config_deliveries_due_idx" ON "mcp_config_deliveries" (greatest("due_at", coalesce("retry_not_before", "due_at")),"agent_id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL;--> statement-breakpoint
DROP INDEX "memory_graph_work_due_idx";--> statement-breakpoint
CREATE INDEX "memory_graph_work_due_idx" ON "memory_graph_work" (greatest("available_at", coalesce("retry_not_before", "available_at")),"project_id") WHERE "available_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "owner_notification_intents_materialize_at_idx";--> statement-breakpoint
CREATE INDEX "owner_notification_intents_materialize_at_idx" ON "owner_notification_intents" (greatest("materialize_at", coalesce("materialize_retry_not_before", "materialize_at")),"id") WHERE "materialize_at" IS NOT NULL AND "materialize_claim_token" IS NULL AND "materialize_retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "poll_guardrail_episodes_retention_due_at_idx";--> statement-breakpoint
CREATE INDEX "poll_guardrail_episodes_retention_due_at_idx" ON "poll_guardrail_episodes" (greatest("retention_due_at", coalesce("retention_retry_not_before", "retention_due_at")),"id") WHERE "retention_due_at" IS NOT NULL AND "retention_claim_token" IS NULL AND "retention_retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "pr_reconciles_task_id_idx";--> statement-breakpoint
CREATE INDEX "pr_reconciles_task_id_idx" ON "pr_reconciles" ("task_id") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX "pr_reconciles_due_idx";--> statement-breakpoint
CREATE INDEX "pr_reconciles_due_idx" ON "pr_reconciles" (greatest("due_at", coalesce("retry_not_before", "due_at")),"id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "project_hook_cleanups_due_idx";--> statement-breakpoint
CREATE INDEX "project_hook_cleanups_due_idx" ON "project_hook_cleanups" (greatest("due_at", coalesce("retry_not_before", "due_at")),"id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL;--> statement-breakpoint
DROP INDEX "project_hook_reconciles_due_idx";--> statement-breakpoint
CREATE INDEX "project_hook_reconciles_due_idx" ON "project_hook_reconciles" (greatest("due_at", coalesce("retry_not_before", "due_at")),"project_id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "project_integrations_teardown_due_idx";--> statement-breakpoint
CREATE INDEX "project_integrations_teardown_due_idx" ON "project_integrations" (greatest("teardown_next_attempt_at", coalesce("teardown_retry_not_before", "teardown_next_attempt_at")),"id") WHERE "teardown_next_attempt_at" IS NOT NULL AND "teardown_claim_token" IS NULL AND "teardown_retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "project_quota_policy_work_due_idx";--> statement-breakpoint
CREATE INDEX "project_quota_policy_work_due_idx" ON "project_quota_policy_work" (greatest("available_at", coalesce("retry_not_before", "available_at")),"project_id") WHERE "available_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "project_webhook_reconciles_due_idx";--> statement-breakpoint
CREATE INDEX "project_webhook_reconciles_due_idx" ON "project_webhook_reconciles" (greatest("due_at", coalesce("retry_not_before", "due_at")),"project_id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "provider_event_receipts_repair_due_idx";--> statement-breakpoint
CREATE INDEX "provider_event_receipts_repair_due_idx" ON "provider_event_receipts" (greatest("repair_due_at", coalesce("repair_retry_not_before", "repair_due_at")),"id") WHERE "repair_due_at" IS NOT NULL AND "repair_claim_token" IS NULL AND "repair_retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "runtimes_safety_check_due_idx";--> statement-breakpoint
CREATE INDEX "runtimes_safety_check_due_idx" ON "runtimes" (greatest("safety_check_at", coalesce("safety_retry_not_before", "safety_check_at")),"id") WHERE "safety_check_at" IS NOT NULL AND "claim_token" IS NULL;--> statement-breakpoint
DROP INDEX "slack_handoff_cards_due_idx";--> statement-breakpoint
CREATE INDEX "slack_handoff_cards_due_idx" ON "slack_handoff_cards" ("repair_due_at","id") WHERE "repair_due_at" IS NOT NULL;--> statement-breakpoint
DROP INDEX "slack_result_card_projection_refresh_idx";--> statement-breakpoint
CREATE INDEX "slack_result_card_projection_refresh_idx" ON "slack_result_card_projections" ("updated_at","id") WHERE "refresh_requested";--> statement-breakpoint
DROP INDEX "task_handoffs_coordinator_due_idx";--> statement-breakpoint
CREATE INDEX "task_handoffs_coordinator_due_idx" ON "task_handoffs" ("coordinator_next_attempt_at") WHERE "return_state" IN ('admitted', 'enqueued', 'removed_before_consumption') AND "coordinator_next_attempt_at" IS NOT NULL;--> statement-breakpoint
DROP INDEX "task_input_mailbox_due_idx";--> statement-breakpoint
CREATE INDEX "task_input_mailbox_due_idx" ON "task_input_mailbox" (greatest("due_at", coalesce("retry_not_before", "due_at")),"id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "tasks_task_data_retention_due_at_idx";--> statement-breakpoint
CREATE INDEX "tasks_task_data_retention_due_at_idx" ON "tasks" (greatest("task_data_retention_due_at", coalesce("task_data_retention_retry_not_before", "task_data_retention_due_at")),"id") WHERE "task_data_retention_due_at" IS NOT NULL AND "task_data_retention_claim_token" IS NULL AND "task_data_retention_retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "tasks_conversation_retention_due_at_idx";--> statement-breakpoint
CREATE INDEX "tasks_conversation_retention_due_at_idx" ON "tasks" (greatest("conversation_retention_due_at", coalesce("conversation_retention_retry_not_before", "conversation_retention_due_at")),"id") WHERE "conversation_retention_due_at" IS NOT NULL AND "conversation_retention_claim_token" IS NULL AND "conversation_retention_retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "tasks_review_notify_due_at_idx";--> statement-breakpoint
CREATE INDEX "tasks_review_notify_due_at_idx" ON "tasks" (greatest("review_notify_due_at", coalesce("review_notify_retry_not_before", "review_notify_due_at")),"id") WHERE "review_notify_due_at" IS NOT NULL AND "review_notify_claim_token" IS NULL AND "review_notify_retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "tasks_quiescence_due_at_idx";--> statement-breakpoint
CREATE INDEX "tasks_quiescence_due_at_idx" ON "tasks" (greatest("quiescence_due_at", coalesce("quiescence_retry_not_before", "quiescence_due_at")),"id") WHERE "quiescence_due_at" IS NOT NULL AND "quiescence_claim_token" IS NULL AND "quiescence_retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "tasks_condition_check_due_at_idx";--> statement-breakpoint
CREATE INDEX "tasks_condition_check_due_at_idx" ON "tasks" (greatest("condition_check_due_at", coalesce("condition_check_retry_not_before", "condition_check_due_at")),"id") WHERE "condition_check_due_at" IS NOT NULL AND "condition_check_claim_token" IS NULL AND "condition_check_retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "user_notifications_condition_check_at_idx";--> statement-breakpoint
CREATE INDEX "user_notifications_condition_check_at_idx" ON "user_notifications" (greatest("condition_check_at", coalesce("condition_check_retry_not_before", "condition_check_at")),"id") WHERE "condition_check_at" IS NOT NULL AND "condition_check_claim_token" IS NULL AND "condition_check_retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "user_notifications_pending_subject_idx";--> statement-breakpoint
CREATE INDEX "user_notifications_pending_subject_idx" ON "user_notifications" ((CASE WHEN "state" = 'pending' THEN "subject_ref" END)) WHERE (CASE WHEN "state" = 'pending' THEN "subject_ref" END) IS NOT NULL;--> statement-breakpoint
DROP INDEX "user_notifications_push_due_idx";--> statement-breakpoint
CREATE INDEX "user_notifications_push_due_idx" ON "user_notifications" ((CASE WHEN "state" = 'pending' THEN greatest("push_due_at", "push_retry_not_before") END),"id") WHERE "push_status" = 'queued' AND "push_retry_gave_up_at" IS NULL AND "push_claim_token" IS NULL AND "push_due_at" IS NOT NULL
          AND ((CASE WHEN "state" = 'pending' THEN greatest("push_due_at", "push_retry_not_before") END)) IS NOT NULL;--> statement-breakpoint
DROP INDEX "validation_rounds_repair_due_at_idx";--> statement-breakpoint
CREATE INDEX "validation_rounds_repair_due_at_idx" ON "validation_rounds" (greatest("repair_due_at", coalesce("repair_retry_not_before", "repair_due_at")),"id") WHERE "repair_due_at" IS NOT NULL AND "repair_claim_token" IS NULL AND "repair_retry_gave_up_at" IS NULL;--> statement-breakpoint
ALTER TABLE "canvas_import_requests" ADD CONSTRAINT "canvas_import_requests_host_task_id_tasks_id_fkey" FOREIGN KEY ("host_task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_inbox" ADD CONSTRAINT "integration_inbox_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_receipts" ADD CONSTRAINT "integration_receipts_owner_task_id_tasks_id_fkey" FOREIGN KEY ("owner_task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_receipts" ADD CONSTRAINT "integration_receipts_tSd6kWTWiuFn_fkey" FOREIGN KEY ("project_api_key_id") REFERENCES "project_api_keys"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_subjects" ADD CONSTRAINT "integration_subjects_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "result_input_invalidation_intents" ADD CONSTRAINT "result_input_invalidation_intents_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_canvas_publish_requests" ADD CONSTRAINT "slack_canvas_publish_requests_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "forge_tag_confirmations" DROP CONSTRAINT "forge_tag_confirmations_inbox_id_integration_inbox_id_fkey", ADD CONSTRAINT "forge_tag_confirmations_inbox_id_integration_inbox_id_fkey" FOREIGN KEY ("inbox_id") REFERENCES "integration_inbox"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "forge_tag_confirmations" DROP CONSTRAINT "forge_tag_confirmations_task_id_tasks_id_fkey", ADD CONSTRAINT "forge_tag_confirmations_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" DROP CONSTRAINT "integration_inbox_deliveries_bbfiQFVgJFWU_fkey", ADD CONSTRAINT "integration_inbox_deliveries_bbfiQFVgJFWU_fkey" FOREIGN KEY ("receipt_id") REFERENCES "integration_receipts"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" DROP CONSTRAINT "integration_inbox_deliveries_task_id_tasks_id_fkey", ADD CONSTRAINT "integration_inbox_deliveries_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pr_reconciles" DROP CONSTRAINT "pr_reconciles_task_id_tasks_id_fkey", ADD CONSTRAINT "pr_reconciles_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_event_receipts" DROP CONSTRAINT "provider_event_receipts_task_fkey", ADD CONSTRAINT "provider_event_receipts_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;