-- Preserve retained history ownership before origin-task retirement clears task_id.
UPDATE memory_changelog c SET project_id = t.project_id FROM tasks t
WHERE c.project_id IS NULL AND c.task_id = t.id;
--> statement-breakpoint
-- Legacy conversations and API identities have no routing claims in the new model.
-- Retire their task-owned state; supported user and manager tasks remain intact.
CREATE TEMP TABLE goal_retired_tasks ON COMMIT DROP AS
  SELECT id FROM tasks
  WHERE kind IN ('api', 'collab') OR origin IN ('api', 'channel') OR integration_id IS NOT NULL;
--> statement-breakpoint
CREATE TEMP TABLE goal_retired_agents ON COMMIT DROP AS
  SELECT id FROM agents WHERE task_id IN (SELECT id FROM goal_retired_tasks);
--> statement-breakpoint
CREATE TEMP TABLE goal_retired_artifacts ON COMMIT DROP AS
  SELECT id FROM artifacts WHERE task_id IN (SELECT id FROM goal_retired_tasks)
;
--> statement-breakpoint
CREATE TEMP TABLE goal_retired_actions ON COMMIT DROP AS
  SELECT id FROM integration_action_receipts
  WHERE task_id IN (SELECT id FROM goal_retired_tasks)
     OR authorizing_agent_id IN (SELECT id FROM goal_retired_agents);
--> statement-breakpoint
CREATE TEMP TABLE goal_retired_items ON COMMIT DROP AS
  SELECT id FROM result_items
  WHERE attempt_id IN (SELECT id FROM result_attempts WHERE task_id IN (SELECT id FROM goal_retired_tasks))
     OR direct_task_id IN (SELECT id FROM goal_retired_tasks)
     OR snapshot_source_task_id IN (SELECT id FROM goal_retired_tasks)
     OR artifact_task_id IN (SELECT id FROM goal_retired_tasks)
     OR artifact_id IN (SELECT id FROM goal_retired_artifacts)
     OR action_receipt_id IN (SELECT id FROM goal_retired_actions)
     OR accepted_result_id IN (SELECT id FROM task_results WHERE task_id IN (SELECT id FROM goal_retired_tasks));
--> statement-breakpoint
CREATE TEMP TABLE goal_retired_publications ON COMMIT DROP AS
  SELECT id FROM result_attempt_publications
  WHERE task_id IN (SELECT id FROM goal_retired_tasks)
     OR primary_item_id IN (SELECT id FROM goal_retired_items);
--> statement-breakpoint
CREATE TEMP TABLE goal_retired_reviews ON COMMIT DROP AS
  SELECT id FROM result_reviews
  WHERE task_id IN (SELECT id FROM goal_retired_tasks)
     OR owning_goal_task_id IN (SELECT id FROM goal_retired_tasks)
     OR goalie_agent_id IN (SELECT id FROM goal_retired_agents)
     OR item_id IN (SELECT id FROM goal_retired_items)
     OR result_publication_id IN (SELECT id FROM goal_retired_publications);
--> statement-breakpoint
DELETE FROM result_member_merge_commands
  WHERE task_id IN (SELECT id FROM goal_retired_tasks)
     OR review_id IN (SELECT id FROM goal_retired_reviews)
     OR result_publication_id IN (SELECT id FROM goal_retired_publications);
--> statement-breakpoint
DELETE FROM result_reviews WHERE id IN (SELECT id FROM goal_retired_reviews);
--> statement-breakpoint
DELETE FROM provider_event_receipts
  WHERE task_id IN (SELECT id FROM goal_retired_tasks)
     OR result_publication_id IN (SELECT id FROM goal_retired_publications);
--> statement-breakpoint
DELETE FROM result_attempt_publications WHERE id IN (SELECT id FROM goal_retired_publications);
--> statement-breakpoint
DELETE FROM result_items WHERE id IN (SELECT id FROM goal_retired_items);
--> statement-breakpoint
DELETE FROM artifacts WHERE id IN (SELECT id FROM goal_retired_artifacts);
--> statement-breakpoint
DELETE FROM integration_action_receipts WHERE id IN (SELECT id FROM goal_retired_actions);
--> statement-breakpoint
DELETE FROM task_document_attachments
  WHERE task_id IN (SELECT id FROM goal_retired_tasks)
     OR granted_by_agent_id IN (SELECT id FROM goal_retired_agents)
     OR revoked_by_agent_id IN (SELECT id FROM goal_retired_agents);
--> statement-breakpoint
WITH RECURSIVE retired AS (
  SELECT id FROM document_proposals
  WHERE task_id IN (SELECT id FROM goal_retired_tasks)
     OR created_by_agent_id IN (SELECT id FROM goal_retired_agents)
  UNION
  SELECT p.id FROM document_proposals p JOIN retired r ON p.parent_proposal_id = r.id OR p.root_proposal_id = r.id
)
DELETE FROM document_proposals WHERE id IN (SELECT id FROM retired);
--> statement-breakpoint
DELETE FROM slack_result_cards WHERE task_id IN (SELECT id FROM goal_retired_tasks);
--> statement-breakpoint
DELETE FROM result_validation_links
  WHERE task_id IN (SELECT id FROM goal_retired_tasks) OR validation_task_id IN (SELECT id FROM goal_retired_tasks);
--> statement-breakpoint
DELETE FROM validation_findings WHERE validation_id IN (SELECT id FROM validations WHERE task_id IN (SELECT id FROM goal_retired_tasks));
--> statement-breakpoint
DELETE FROM validations WHERE task_id IN (SELECT id FROM goal_retired_tasks);
--> statement-breakpoint
DELETE FROM validation_rounds WHERE task_id IN (SELECT id FROM goal_retired_tasks);
--> statement-breakpoint
UPDATE task_results SET current_attempt_id = NULL WHERE task_id IN (SELECT id FROM goal_retired_tasks);
--> statement-breakpoint
UPDATE tasks SET replacement_source_attempt_id = NULL
  WHERE replacement_source_attempt_id IN (SELECT id FROM result_attempts WHERE task_id IN (SELECT id FROM goal_retired_tasks));
--> statement-breakpoint
DELETE FROM result_attempts WHERE task_id IN (SELECT id FROM goal_retired_tasks);
--> statement-breakpoint
DELETE FROM task_results WHERE task_id IN (SELECT id FROM goal_retired_tasks);
--> statement-breakpoint
DELETE FROM tasks WHERE id IN (SELECT id FROM goal_retired_tasks);
--> statement-breakpoint
-- Per-task periodic cloning and callback work cannot dispatch after the cutover.
UPDATE task_effects SET state = 'dead', lease_token = NULL, lease_expires_at = NULL,
  last_error = 'retired integration task effect'
  WHERE effect_kind IN ('periodic_clone', 'api_completion_callback') AND state IN ('pending', 'leased', 'ambiguous');
--> statement-breakpoint
-- Persist the execution contract for supported tasks before enforcing NOT NULL.
UPDATE tasks SET execution_policy = jsonb_build_object(
  'version', 1, 'startMode', CASE WHEN kind = 'manager' THEN 'direct' ELSE 'plan' END,
  'planApproval', require_plan_approval, 'askUserAllowed', true, 'autonomous', next_run_at IS NOT NULL OR repeat_count IS NOT NULL OR repeat_unit IS NOT NULL,
  'deliveryCode', delivery_code, 'resultRequirement', result_requirement,
  'retention', 'standard', 'dormancy', CASE WHEN next_run_at IS NOT NULL OR repeat_count IS NOT NULL OR repeat_unit IS NOT NULL THEN 'disabled' ELSE 'enabled' END
) WHERE execution_policy IS NULL;
