-- Remove the REST API loop provider's data before its schema objects are dropped.
CREATE TEMP TABLE api_loop_ids ON COMMIT DROP AS
  SELECT DISTINCT loop_id AS id FROM project_subscriptions WHERE provider = 'api';--> statement-breakpoint
DELETE FROM integration_inbox WHERE provider = 'api';--> statement-breakpoint
DELETE FROM integration_inbox_deliveries
  WHERE selected_loop_id IN (SELECT id FROM api_loop_ids)
    OR selected_revision_id IN (SELECT r.id FROM project_loop_revisions r WHERE r.loop_id IN (SELECT id FROM api_loop_ids))
    OR selected_subscription_id IN (SELECT s.id FROM project_subscriptions s WHERE s.loop_id IN (SELECT id FROM api_loop_ids));--> statement-breakpoint
DELETE FROM integration_receipts WHERE provider = 'api';--> statement-breakpoint
DELETE FROM integration_subjects WHERE provider = 'api';--> statement-breakpoint
DELETE FROM integration_connection_defaults WHERE provider = 'api';--> statement-breakpoint
DELETE FROM integration_provider_health WHERE provider = 'api';--> statement-breakpoint
DELETE FROM integration_user_notices WHERE provider = 'api';--> statement-breakpoint
DELETE FROM integration_channel_context WHERE provider = 'api';--> statement-breakpoint
DELETE FROM integration_channel_rebinds WHERE provider = 'api';--> statement-breakpoint
DELETE FROM integration_loop_seed_demands WHERE provider = 'api';--> statement-breakpoint
DELETE FROM integration_loop_seed_states WHERE provider = 'api';--> statement-breakpoint
DELETE FROM project_routing_keys WHERE provider = 'api';--> statement-breakpoint
UPDATE project_loops SET current_revision_id = NULL WHERE id IN (SELECT id FROM api_loop_ids);--> statement-breakpoint
DELETE FROM project_api_keys WHERE loop_id IN (SELECT id FROM api_loop_ids);--> statement-breakpoint
DELETE FROM project_subscriptions WHERE loop_id IN (SELECT id FROM api_loop_ids);--> statement-breakpoint
DELETE FROM project_loop_revisions WHERE loop_id IN (SELECT id FROM api_loop_ids);--> statement-breakpoint
DELETE FROM project_loops WHERE id IN (SELECT id FROM api_loop_ids);--> statement-breakpoint
UPDATE project_loop_revisions SET config = config - 'inputs' - 'metadata'
  WHERE config ?| ARRAY['inputs', 'metadata'];--> statement-breakpoint
DELETE FROM analytics_archived_tasks WHERE source::text = 'api';
