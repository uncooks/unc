UPDATE tasks t
SET task_data_retention_due_at = greatest(s.finished_at, coalesce(t.error_archived_at, s.finished_at))
  + p.task_data_retention_days * interval '1 day'
FROM task_states s, projects p
WHERE s.task_id = t.id AND p.id = t.project_id
  AND t.task_data_retention_due_at IS NULL
  AND p.task_data_retention_days > 0 AND s.finished_at IS NOT NULL
  AND s.phase = 'closed'
  AND (s.outcome IN ('success', 'abandoned') OR (s.outcome = 'error' AND t.error_archived_at IS NOT NULL));
--> statement-breakpoint
UPDATE tasks t
SET conversation_retention_due_at = t.queue_released_at
  + coalesce(p.conversation_retention_override_days, 90) * interval '1 day'
FROM task_states s, projects p, task_dormant_episode_owners e
WHERE s.task_id = t.id AND p.id = t.project_id AND e.task_id = t.id
  AND t.conversation_retention_due_at IS NULL AND t.queue_released_at IS NOT NULL
  AND t.kind <> 'goal'
  AND (t.kind = 'collab' OR (t.origin = 'channel' AND t.integration_id IS NOT NULL))
  AND s.phase = 'assess' AND s.assess_mode = 'dormant';
--> statement-breakpoint
UPDATE task_external_refs r
SET retention_due_at = r.closed_at
  + coalesce(p.conversation_retention_override_days, 90) * interval '1 day'
FROM projects p
WHERE p.id = r.project_id AND r.retention_due_at IS NULL
  AND r.provider = 'slack' AND r.kind IN ('breakout', 'dm') AND r.closed_at IS NOT NULL;
--> statement-breakpoint
UPDATE outbound_external_messages m
SET retention_due_at = m.created_at
  + coalesce(p.conversation_retention_override_days, 90) * interval '1 day'
FROM projects p
WHERE p.id = m.project_id AND m.retention_due_at IS NULL AND m.external_message_id IS NOT NULL;
--> statement-breakpoint
UPDATE task_external_ref_audit_facts
SET identity_prune_due_at = identity_retain_until
WHERE identity_prune_due_at IS NULL AND provider = 'slack' AND external_id IS NOT NULL;
--> statement-breakpoint
UPDATE slack_pending_dm_decisions d
SET privacy_due_at = CASE
  WHEN (d.scrubbed_at IS NULL AND d.resolution = 'resolved' AND d.resolved_task_id IS NULL
    AND d.input_activated_at IS NULL AND d.activation_abandoned_reason IS NULL)
    OR (d.scrubbed_at IS NULL AND d.resolution <> 'pending'
      AND (d.resolution <> 'resolved' OR d.input_activated_at IS NOT NULL OR d.activation_abandoned_reason IS NOT NULL))
    OR EXISTS (SELECT 1 FROM slack_pending_dm_messages m WHERE m.decision_id = d.id
      AND m.scrubbed_at IS NULL AND d.scrubbed_at IS NOT NULL)
  THEN date_trunc('milliseconds', now())
  ELSE d.scrubbed_at + coalesce(p.conversation_retention_override_days, 90) * interval '1 day'
END
FROM projects p
WHERE p.id = d.project_id AND d.privacy_due_at IS NULL
  AND (d.scrubbed_at IS NOT NULL
    OR (d.resolution = 'resolved' AND d.resolved_task_id IS NULL AND d.input_activated_at IS NULL
      AND d.activation_abandoned_reason IS NULL)
    OR (d.resolution <> 'pending' AND (d.resolution <> 'resolved'
      OR d.input_activated_at IS NOT NULL OR d.activation_abandoned_reason IS NOT NULL)));
--> statement-breakpoint
-- Keep this container predicate aligned with uncBreakoutContainerPresentSql.
UPDATE tasks t SET unc_breakout_repair_due_at = date_trunc('milliseconds', now())
WHERE t.unc_breakout_repair_due_at IS NULL
  AND EXISTS (SELECT 1 FROM slack_event_notices n WHERE n.task_id = t.id AND n.purpose = 'ui-breakout-started')
  AND NOT EXISTS (SELECT 1 FROM task_external_refs unc_container
    WHERE unc_container.task_id = t.id AND unc_container.provider = 'unc'
      AND unc_container.kind = 'unc_breakout' AND unc_container.external_id = 'unc:' || t.id);
