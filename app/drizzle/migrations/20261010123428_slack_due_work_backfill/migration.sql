UPDATE inbound_provider_messages
SET queue_feedback_due_at = date_trunc('milliseconds', now())
WHERE queue_feedback_state = 'pending' AND queue_feedback_due_at IS NULL;
--> statement-breakpoint
UPDATE dev_task_terminal_notifications
SET slack_next_attempt_at = date_trunc('milliseconds', now())
WHERE slack_next_attempt_at IS NULL AND terminal_status IS NOT NULL
  AND ((slack_delivered_at IS NULL AND slack_undeliverable_reason IS NULL)
    OR (terminal_status = 'completed' AND slack_delivered_at > now() - interval '7 days'
      AND slack_card_settled_at IS NULL));
--> statement-breakpoint
WITH candidates AS (
  SELECT p.account_integration_id, min(CASE
    WHEN s.roster_scan_state = 'pending' OR s.roster_scan_started_at IS NULL
      OR s.roster_scan_started_at + interval '30 minutes' <= now()
      THEN date_trunc('milliseconds', now())
    ELSE s.roster_scan_started_at + interval '30 minutes' END) AS due_at
  FROM project_integrations p
  JOIN slack_project_binding_settings s ON s.project_integration_id = p.id
  WHERE p.disabled_at IS NULL AND s.roster_scan_state IN ('pending', 'running')
  GROUP BY p.account_integration_id
)
UPDATE account_integrations a SET roster_scan_due_at = c.due_at
FROM candidates c WHERE a.id = c.account_integration_id AND a.provider = 'slack'
  AND a.disabled_at IS NULL AND a.roster_scan_due_at IS NULL;
--> statement-breakpoint
WITH suppression AS (
  SELECT n.id, (NOT EXISTS (
    SELECT 1 FROM slack_project_binding_settings s
    WHERE s.project_integration_id = n.integration_id AND s.task_notifications_enabled = true
  ) OR (n.source_ref_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM task_external_refs r WHERE r.id = n.source_ref_id AND r.provider = 'slack'
  ))) AS suppressed FROM slack_task_notifications n
)
UPDATE slack_task_notifications n
SET desired_suppressed = s.suppressed, desired_generation = n.desired_generation + 1,
    next_attempt_at = date_trunc('milliseconds', now()), dispatch_attempts = 0,
    undeliverable_reason = NULL, updated_at = date_trunc('milliseconds', now())
FROM suppression s WHERE n.id = s.id AND n.desired_suppressed IS DISTINCT FROM s.suppressed;
--> statement-breakpoint
UPDATE slack_task_notifications n
SET desired_state = 'queued', desired_cause = 'pending_input_repair',
    desired_generation = n.desired_generation + 1,
    source_card_change_seq = (SELECT t.card_change_seq FROM tasks t WHERE t.id = n.task_id),
    next_attempt_at = date_trunc('milliseconds', now()), dispatch_attempts = 0,
    undeliverable_reason = NULL, updated_at = date_trunc('milliseconds', now())
WHERE n.desired_state NOT IN ('completed', 'cancelled', 'failed', 'superseded', 'unreachable', 'queued')
  AND EXISTS (SELECT 1 FROM tasks t JOIN task_states s ON s.task_id = t.id
    WHERE t.id = n.task_id AND s.phase <> 'closed' AND t.card_change_seq IS NOT NULL
      AND t.card_change_seq >= coalesce(n.source_card_change_seq, 0))
  AND EXISTS (SELECT 1 FROM pending_agent_inputs i WHERE i.task_id = n.task_id
    AND i.kind = 'system_notice' AND i.notification_id LIKE 'slack-inbound-message:%'
    AND i.dispatch_claimed_at IS NULL);
--> statement-breakpoint
UPDATE inbound_provider_messages m SET ack_next_attempt_at = date_trunc('milliseconds', now())
WHERE m.ack_next_attempt_at IS NULL AND (
  m.ack_desired_reaction IS DISTINCT FROM m.ack_applied_reaction
  OR (m.ack_desired_reaction IS NOT NULL AND (
    NOT EXISTS (SELECT 1 FROM slack_project_binding_settings s
      WHERE s.project_integration_id = m.integration_id AND s.task_notifications_enabled = true)
    OR NOT EXISTS (SELECT 1 FROM task_external_refs r WHERE r.id = m.source_ref_id AND r.provider = 'slack')
    OR EXISTS (SELECT 1 FROM tasks t JOIN task_states s ON s.task_id = t.id
      WHERE t.id = m.task_id AND s.phase = 'closed')
  )));
--> statement-breakpoint
UPDATE inbound_provider_messages SET obligation_repair_at = date_trunc('milliseconds', now())
WHERE question_obligation_pending_at IS NOT NULL AND obligation_repair_at IS NULL;
--> statement-breakpoint
UPDATE outbound_external_messages SET reconcile_due_at = created_at + interval '2 minutes'
WHERE external_message_id IS NULL AND body_text IS NOT NULL AND reconcile_due_at IS NULL;
--> statement-breakpoint
UPDATE slack_pending_dm_decisions
SET activation_abandoned_reason = 'conversation_deleted', activation_next_attempt_at = NULL,
    updated_at = date_trunc('milliseconds', now())
WHERE scrubbed_at IS NULL AND resolution = 'resolved' AND resolved_task_id IS NULL
  AND input_activated_at IS NULL AND activation_abandoned_reason IS NULL;
--> statement-breakpoint
UPDATE slack_pending_dm_decisions SET privacy_due_at = date_trunc('milliseconds', now())
WHERE privacy_due_at IS NULL AND scrubbed_at IS NULL AND resolution <> 'pending'
  AND (resolution <> 'resolved' OR input_activated_at IS NOT NULL OR activation_abandoned_reason IS NOT NULL);
--> statement-breakpoint
UPDATE slack_pending_dm_decisions d
SET privacy_due_at = d.scrubbed_at + coalesce(p.conversation_retention_override_days, 90) * interval '1 day'
FROM projects p WHERE p.id = d.project_id AND d.scrubbed_at IS NOT NULL AND d.privacy_due_at IS NULL;
--> statement-breakpoint
UPDATE task_external_refs SET status_refresh_at = date_trunc('milliseconds', now())
WHERE provider = 'slack' AND kind IN ('breakout', 'dm') AND status_text IS NOT NULL AND status_refresh_at IS NULL;
--> statement-breakpoint
INSERT INTO document_sync_drains (document_id, due_at)
SELECT DISTINCT document_id, date_trunc('milliseconds', now()) FROM canvas_sync_requests ORDER BY document_id
ON CONFLICT (document_id) DO UPDATE SET due_at = coalesce(document_sync_drains.due_at, excluded.due_at);
