UPDATE dev_task_terminal_notifications AS d
SET terminal_cycle = (
  SELECT (e.payload->>'cycle')::integer
  FROM events AS e
  WHERE e.task_id = d.target_task_id
    AND e.lifecycle_subject_kind = 'task'
    AND e.event_type IN ('TaskCompleted', 'TaskCancelled', 'TaskFailed')
  ORDER BY e.created_at, e.id
  LIMIT 1
)
WHERE d.terminal_status IS NOT NULL
  AND d.terminal_cycle IS NULL;--> statement-breakpoint
UPDATE dev_task_terminal_notifications
SET slack_card_settled_at = date_trunc('milliseconds', now())
WHERE slack_delivered_at IS NOT NULL
  AND slack_card_settled_at IS NULL;
