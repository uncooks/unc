-- Reevaluate archived tasks under Result-linked retention, preserving live leases.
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
