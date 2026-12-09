UPDATE tasks AS t
SET red_notified_at = date_trunc('milliseconds', now())
FROM task_states AS s
WHERE s.task_id = t.id
  AND t.red_notified_at IS NULL
  AND (
    (s.phase <> 'closed' AND EXISTS (
      SELECT 1 FROM agents AS a
      WHERE a.task_id = t.id AND a.state = 'errored' AND a.retry_not_before IS NULL
    ))
    OR (s.phase = 'closed' AND s.outcome = 'error' AND t.error_archived_at IS NULL)
  );
