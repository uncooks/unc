DROP TRIGGER task_retention_account_delete ON accounts;
--> statement-breakpoint
DROP TRIGGER task_retention_account_teardown ON accounts;
--> statement-breakpoint
DROP TRIGGER task_retention_delete ON integration_action_receipts;
--> statement-breakpoint
DROP TRIGGER task_retention_insert ON integration_action_receipts;
--> statement-breakpoint
DROP TRIGGER task_retention_update ON integration_action_receipts;
--> statement-breakpoint
DROP TRIGGER task_retention_delete ON integration_outbox;
--> statement-breakpoint
DROP TRIGGER task_retention_insert ON integration_outbox;
--> statement-breakpoint
DROP TRIGGER task_retention_update ON integration_outbox;
--> statement-breakpoint
DROP TRIGGER task_retention_delete ON memory_stages;
--> statement-breakpoint
DROP TRIGGER task_retention_insert ON memory_stages;
--> statement-breakpoint
DROP TRIGGER task_retention_update ON memory_stages;
--> statement-breakpoint
DROP TRIGGER task_retention_delete ON pending_agent_inputs;
--> statement-breakpoint
DROP TRIGGER task_retention_insert ON pending_agent_inputs;
--> statement-breakpoint
DROP TRIGGER task_retention_update ON pending_agent_inputs;
--> statement-breakpoint
DROP TRIGGER a_task_retention_seed_guard ON projects;
--> statement-breakpoint
DROP TRIGGER task_retention_project_delete ON projects;
--> statement-breakpoint
DROP TRIGGER task_retention_project_policy ON projects;
--> statement-breakpoint
DROP TRIGGER task_retention_retire_guard ON projects;
--> statement-breakpoint
DROP TRIGGER task_retention_delete ON provider_event_receipts;
--> statement-breakpoint
DROP TRIGGER task_retention_insert ON provider_event_receipts;
--> statement-breakpoint
DROP TRIGGER task_retention_update ON provider_event_receipts;
--> statement-breakpoint
DROP TRIGGER task_retention_delete ON result_attempts;
--> statement-breakpoint
DROP TRIGGER task_retention_insert ON result_attempts;
--> statement-breakpoint
DROP TRIGGER task_retention_update ON result_attempts;
--> statement-breakpoint
DROP TRIGGER task_retention_delete ON result_items;
--> statement-breakpoint
DROP TRIGGER task_retention_insert ON result_items;
--> statement-breakpoint
DROP TRIGGER task_retention_update ON result_items;
--> statement-breakpoint
DROP TRIGGER task_retention_delete ON result_member_merge_commands;
--> statement-breakpoint
DROP TRIGGER task_retention_insert ON result_member_merge_commands;
--> statement-breakpoint
DROP TRIGGER task_retention_update ON result_member_merge_commands;
--> statement-breakpoint
DROP TRIGGER task_retention_delete ON result_reviews;
--> statement-breakpoint
DROP TRIGGER task_retention_insert ON result_reviews;
--> statement-breakpoint
DROP TRIGGER task_retention_update ON result_reviews;
--> statement-breakpoint
DROP TRIGGER task_retention_delete ON task_attachments;
--> statement-breakpoint
DROP TRIGGER task_retention_insert ON task_attachments;
--> statement-breakpoint
DROP TRIGGER task_retention_update ON task_attachments;
--> statement-breakpoint
DROP TRIGGER task_retention_delete ON task_effects;
--> statement-breakpoint
DROP TRIGGER task_retention_insert ON task_effects;
--> statement-breakpoint
DROP TRIGGER task_retention_update ON task_effects;
--> statement-breakpoint
DROP TRIGGER task_retention_delete ON task_results;
--> statement-breakpoint
DROP TRIGGER task_retention_insert ON task_results;
--> statement-breakpoint
DROP TRIGGER task_retention_update ON task_results;
--> statement-breakpoint
DROP TRIGGER task_retention_claim_delete ON task_retention_claims;
--> statement-breakpoint
DROP TRIGGER task_retention_claim_replace ON task_retention_claims;
--> statement-breakpoint
DROP TRIGGER task_retention_delete ON task_states;
--> statement-breakpoint
DROP TRIGGER task_retention_insert ON task_states;
--> statement-breakpoint
DROP TRIGGER task_retention_update ON task_states;
--> statement-breakpoint
DROP TRIGGER a_task_retention_seed_guard ON tasks;
--> statement-breakpoint
DROP TRIGGER task_retention_retire_guard ON tasks;
--> statement-breakpoint
DROP TRIGGER task_retention_task_anchors ON tasks;
--> statement-breakpoint
DROP TRIGGER task_retention_task_delete ON tasks;
--> statement-breakpoint
DROP TRIGGER task_retention_task_insert ON tasks;
--> statement-breakpoint
DROP FUNCTION task_retention_track_account_teardown();
--> statement-breakpoint
DROP FUNCTION task_retention_track_attempt();
--> statement-breakpoint
DROP FUNCTION task_retention_track_claim();
--> statement-breakpoint
DROP FUNCTION task_retention_track_direct();
--> statement-breakpoint
DROP FUNCTION task_retention_track_project();
--> statement-breakpoint
DROP FUNCTION task_retention_track_result();
--> statement-breakpoint
DROP FUNCTION task_retention_track_result_item();
--> statement-breakpoint
DROP FUNCTION task_retention_track_task();
--> statement-breakpoint
DROP FUNCTION task_retention_attempt_owners(ids text[]);
--> statement-breakpoint
DROP FUNCTION task_retention_invalidate(task_ids text[], project_ids text[], prior_owner text, prior_token text);
--> statement-breakpoint
DROP FUNCTION task_retention_result_owners(ids text[]);
--> statement-breakpoint
DROP FUNCTION task_retention_retire_guard();
--> statement-breakpoint
DROP FUNCTION task_retention_seed_guard();
