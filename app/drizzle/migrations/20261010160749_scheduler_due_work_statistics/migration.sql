-- Refresh deadline selectivity after scheduler, retention, and Slack backfills.
-- Sparse updates on history tables can remain below autoanalyze thresholds.
ANALYZE "events" ("id", "followup_repair_at", "followup_repair_claim_token", "followup_repair_claim_until", "followup_input_enqueued_at");
--> statement-breakpoint
ANALYZE "account_integrations" ("id", "roster_scan_due_at", "roster_claim_token", "roster_claim_until", "teardown_claim_token", "teardown_claim_until", "teardown_next_attempt_at", "provider");
--> statement-breakpoint
ANALYZE "agents" ("id", "stranded_repair_at", "stranded_repair_claim_token", "stranded_repair_claim_until", "runtime_id");
--> statement-breakpoint
ANALYZE "dev_task_terminal_notifications" ("id", "coordinator_next_attempt_at", "coordinator_claim_token", "coordinator_claim_until", "slack_claim_token", "slack_claim_until", "slack_next_attempt_at");
--> statement-breakpoint
ANALYZE "document_sync_drains" ("document_id", "due_at", "claim_token", "claim_until");
--> statement-breakpoint
ANALYZE "git_push_requests" ("id", "deadline_claim_token", "deadline_claim_until", "deadline_at", "state");
--> statement-breakpoint
ANALYZE "inbound_provider_messages" ("id", "queue_feedback_due_at", "queue_feedback_claim_token", "queue_feedback_claim_until", "ack_claim_token", "ack_claim_until", "obligation_repair_at", "obligation_claim_token", "obligation_claim_until", "ack_next_attempt_at");
--> statement-breakpoint
ANALYZE "outbound_external_messages" ("id", "retention_due_at", "retention_claim_token", "retention_claim_until", "reconcile_due_at", "reconcile_claim_token", "reconcile_claim_until", "external_message_id");
--> statement-breakpoint
ANALYZE "owner_notification_intents" ("id", "materialize_at", "materialize_claim_token", "materialize_claim_until", "consumed_at");
--> statement-breakpoint
ANALYZE "poll_guardrail_episodes" ("id", "retention_due_at", "retention_claim_token", "retention_claim_until", "ended_at", "actions");
--> statement-breakpoint
ANALYZE "project_integrations" ("id", "teardown_claim_token", "teardown_claim_until", "teardown_next_attempt_at", "account_integration_id");
--> statement-breakpoint
ANALYZE "result_input_invalidation_intents" ("id", "claim_token", "claim_until", "available_at", "consumed_at");
--> statement-breakpoint
ANALYZE "runtimes" ("id", "safety_check_at", "worktree_sweep_due_at", "claim_token", "claim_until", "usage_probe_due_at");
--> statement-breakpoint
ANALYZE "scheduler_wakeups" ("runtime_id", "due_at", "lease_token", "lease_until");
--> statement-breakpoint
ANALYZE "slack_pending_dm_decisions" ("id", "privacy_due_at", "privacy_claim_token", "privacy_claim_until", "activation_claim_token", "activation_claim_until", "picker_claim_token", "picker_claim_until", "activation_next_attempt_at", "picker_next_attempt_at");
--> statement-breakpoint
ANALYZE "task_external_ref_audit_facts" ("id", "identity_prune_due_at", "identity_prune_claim_token", "identity_prune_claim_until");
--> statement-breakpoint
ANALYZE "task_external_refs" ("id", "retention_due_at", "retention_claim_token", "retention_claim_until", "status_refresh_at", "status_claim_token", "status_claim_until", "provider", "kind");
--> statement-breakpoint
ANALYZE "tasks" ("id", "review_notify_due_at", "review_notify_claim_token", "review_notify_claim_until", "condition_check_due_at", "condition_check_claim_token", "condition_check_claim_until", "task_data_retention_due_at", "task_data_retention_claim_token", "task_data_retention_claim_until", "conversation_retention_due_at", "conversation_retention_claim_token", "conversation_retention_claim_until", "unc_breakout_repair_due_at", "unc_breakout_repair_claim_token", "unc_breakout_repair_claim_until");
--> statement-breakpoint
ANALYZE "user_notifications" ("id", "condition_check_at", "condition_check_claim_token", "condition_check_claim_until", "state");
--> statement-breakpoint
ANALYZE "validation_rounds" ("id", "repair_due_at", "repair_claim_token", "repair_claim_until");
