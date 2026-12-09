-- Rearm unreconciled child-task PR reconciles whose current retry episode
-- began at or after 2026-11-18 18:00 UTC, whatever its failure, except
-- credential-blocked and unit-rejected rows.
UPDATE pr_reconciles
SET retry_attempts = 0,
    retry_first_failed_at = NULL,
    retry_not_before = NULL,
    retry_gave_up_at = NULL,
    retry_last_error = NULL,
    due_at = clock_timestamp()
WHERE reconciled_generation < generation
  AND retry_first_failed_at >= '2026-11-18T18:00:00Z'::timestamptz
  AND (
    retry_last_error IS NULL
    OR retry_last_error NOT IN ('external_cause_blocked', 'external_unit_rejected')
  )
  AND EXISTS (
    SELECT 1
    FROM artifacts a
    JOIN tasks t ON t.id = a.task_id
    WHERE a.type = 'pr'
      AND a.pr_number = pr_reconciles.pr_number
      AND t.project_id = pr_reconciles.project_id
      AND t.parent_task_id IS NOT NULL
  );
