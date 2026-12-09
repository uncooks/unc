ALTER TABLE "account_integrations" ADD COLUMN "roster_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD COLUMN "roster_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD COLUMN "roster_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD COLUMN "roster_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD COLUMN "roster_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD COLUMN "teardown_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD COLUMN "teardown_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD COLUMN "teardown_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD COLUMN "teardown_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD COLUMN "teardown_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "stranded_repair_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "stranded_repair_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "stranded_repair_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "stranded_repair_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "stranded_repair_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "ci_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "ci_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "ci_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "ci_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "ci_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "mergeability_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "mergeability_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "mergeability_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "mergeability_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "mergeability_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "ci_retry_head_sha" text;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "mergeability_retry_head_sha" text;--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" ADD COLUMN "coordinator_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" ADD COLUMN "coordinator_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" ADD COLUMN "coordinator_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" ADD COLUMN "coordinator_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" ADD COLUMN "coordinator_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" ADD COLUMN "slack_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" ADD COLUMN "slack_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" ADD COLUMN "slack_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" ADD COLUMN "slack_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" ADD COLUMN "slack_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "document_sync_drains" ADD COLUMN "retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "document_sync_drains" ADD COLUMN "retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "document_sync_drains" ADD COLUMN "retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "document_sync_drains" ADD COLUMN "retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "document_sync_drains" ADD COLUMN "retry_last_error" text;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "followup_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "followup_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "followup_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "followup_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "followup_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "queue_feedback_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "queue_feedback_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "queue_feedback_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "queue_feedback_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "queue_feedback_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "ack_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "ack_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "ack_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "ack_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "ack_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "obligation_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "obligation_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "obligation_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "obligation_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "obligation_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "memory_graph_work" ADD COLUMN "retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "memory_graph_work" ADD COLUMN "retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "memory_graph_work" ADD COLUMN "retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "memory_graph_work" ADD COLUMN "retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "memory_graph_work" ADD COLUMN "retry_last_error" text;--> statement-breakpoint
ALTER TABLE "outbound_external_messages" ADD COLUMN "retention_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "outbound_external_messages" ADD COLUMN "retention_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "outbound_external_messages" ADD COLUMN "retention_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "outbound_external_messages" ADD COLUMN "retention_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "outbound_external_messages" ADD COLUMN "retention_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "outbound_external_messages" ADD COLUMN "reconcile_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "outbound_external_messages" ADD COLUMN "reconcile_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "outbound_external_messages" ADD COLUMN "reconcile_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "outbound_external_messages" ADD COLUMN "reconcile_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "outbound_external_messages" ADD COLUMN "reconcile_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "owner_notification_intents" ADD COLUMN "materialize_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "owner_notification_intents" ADD COLUMN "materialize_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "owner_notification_intents" ADD COLUMN "materialize_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "owner_notification_intents" ADD COLUMN "materialize_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "owner_notification_intents" ADD COLUMN "materialize_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "owner_notification_intents" ADD COLUMN "settlement_reason" text;--> statement-breakpoint
ALTER TABLE "poll_guardrail_episodes" ADD COLUMN "retention_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "poll_guardrail_episodes" ADD COLUMN "retention_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "poll_guardrail_episodes" ADD COLUMN "retention_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "poll_guardrail_episodes" ADD COLUMN "retention_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "poll_guardrail_episodes" ADD COLUMN "retention_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD COLUMN "teardown_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD COLUMN "teardown_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD COLUMN "teardown_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD COLUMN "teardown_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD COLUMN "teardown_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "provider_event_receipts" ADD COLUMN "repair_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_event_receipts" ADD COLUMN "repair_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "provider_event_receipts" ADD COLUMN "repair_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "provider_event_receipts" ADD COLUMN "repair_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "provider_event_receipts" ADD COLUMN "repair_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "safety_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "safety_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "safety_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "scheduler_wakeups" ADD COLUMN "retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "scheduler_wakeups" ADD COLUMN "retry_last_error" text;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "privacy_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "privacy_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "privacy_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "privacy_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "privacy_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "activation_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "activation_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "activation_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "activation_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "activation_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "picker_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "picker_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "picker_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "picker_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "picker_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "retry_last_error" text;--> statement-breakpoint
ALTER TABLE "task_external_ref_audit_facts" ADD COLUMN "identity_prune_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "task_external_ref_audit_facts" ADD COLUMN "identity_prune_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_external_ref_audit_facts" ADD COLUMN "identity_prune_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_external_ref_audit_facts" ADD COLUMN "identity_prune_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_external_ref_audit_facts" ADD COLUMN "identity_prune_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "task_external_refs" ADD COLUMN "retention_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "task_external_refs" ADD COLUMN "retention_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_external_refs" ADD COLUMN "retention_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_external_refs" ADD COLUMN "retention_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_external_refs" ADD COLUMN "retention_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "task_external_refs" ADD COLUMN "status_refresh_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "task_external_refs" ADD COLUMN "status_refresh_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_external_refs" ADD COLUMN "status_refresh_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_external_refs" ADD COLUMN "status_refresh_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_external_refs" ADD COLUMN "status_refresh_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "review_notify_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "review_notify_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "review_notify_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "review_notify_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "review_notify_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "condition_check_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "condition_check_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "condition_check_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "condition_check_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "condition_check_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "task_data_retention_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "task_data_retention_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "task_data_retention_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "task_data_retention_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "task_data_retention_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "conversation_retention_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "conversation_retention_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "conversation_retention_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "conversation_retention_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "conversation_retention_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "unc_breakout_repair_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "unc_breakout_repair_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "unc_breakout_repair_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "unc_breakout_repair_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "unc_breakout_repair_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "user_notifications" ADD COLUMN "condition_check_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "user_notifications" ADD COLUMN "condition_check_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "user_notifications" ADD COLUMN "condition_check_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "user_notifications" ADD COLUMN "condition_check_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "user_notifications" ADD COLUMN "condition_check_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "user_notifications" ADD COLUMN "push_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "user_notifications" ADD COLUMN "push_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "user_notifications" ADD COLUMN "push_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "user_notifications" ADD COLUMN "push_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "user_notifications" ADD COLUMN "push_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "validation_rounds" ADD COLUMN "repair_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "validation_rounds" ADD COLUMN "repair_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "validation_rounds" ADD COLUMN "repair_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "validation_rounds" ADD COLUMN "repair_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "validation_rounds" ADD COLUMN "repair_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "runtimes" ALTER COLUMN "safety_check_at" SET DEFAULT now();--> statement-breakpoint
CREATE INDEX "agents_runtime_id_idx" ON "agents" ("runtime_id");--> statement-breakpoint
ALTER TABLE "user_notifications" DROP CONSTRAINT "user_notifications_attempts_check", ADD CONSTRAINT "user_notifications_attempts_check" CHECK ("push_attempts" >= 0);