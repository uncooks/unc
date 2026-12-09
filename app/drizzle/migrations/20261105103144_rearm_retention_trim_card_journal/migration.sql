-- Reevaluate closed tasks once settled provider journals and group-held attachments
-- stop pinning retention, and restart gave-up episodes, preserving live leases.
UPDATE tasks t
SET task_data_retention_due_at = least(t.task_data_retention_due_at, clock_timestamp()),
    task_data_retention_retry_attempts = 0,
    task_data_retention_retry_first_failed_at = NULL,
    task_data_retention_retry_not_before = NULL,
    task_data_retention_retry_gave_up_at = NULL,
    task_data_retention_retry_last_error = NULL
FROM task_states s, projects p
WHERE s.task_id = t.id AND p.id = t.project_id
  AND p.task_data_retention_days > 0
  AND s.phase = 'closed' AND s.finished_at IS NOT NULL
  AND (s.outcome IN ('success', 'abandoned') OR (s.outcome = 'error' AND t.error_archived_at IS NOT NULL));
--> statement-breakpoint
-- Upsert journal rows of deleted tasks; their delete markers stay for reconnects.
DELETE FROM task_card_changes c
WHERE c.kind = 'upsert'
  AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = c.task_id);
--> statement-breakpoint
-- Delete markers past the persisted client cache lifetime (PERSIST_MAX_AGE, 3 days),
-- raising each project's journal floor in the same statement.
WITH pruned AS (
  DELETE FROM task_card_changes
  WHERE kind = 'delete' AND created_at < clock_timestamp() - interval '3 days'
  RETURNING project_id, card_change_seq
)
UPDATE project_task_card_counters c
SET journal_floor_seq = greatest(c.journal_floor_seq, p.max_seq)
FROM (SELECT project_id, max(card_change_seq) AS max_seq FROM pruned GROUP BY project_id) p
WHERE c.project_id = p.project_id;
