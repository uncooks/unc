-- Restart the teardown continuations of tasks still closed in the cycle that armed them.
-- Effect settlement locks the task before it reads the retry clock, so holding that lock
-- keeps a concurrent settlement from writing back a deadline this migration clears.
-- Locks follow the order every task batch uses: root collabs, goals, then the rest by id.
SELECT t.id
FROM tasks t
JOIN task_states s ON s.task_id = t.id AND s.phase = 'closed'
WHERE EXISTS (
  SELECT 1
  FROM task_effects e
  WHERE e.task_id = t.id
    AND e.origin_cycle = s.cycle
    AND e.effect_kind = 'db_repair'
    AND e.payload->>'repairKey' = 'terminal_teardown_backfill:' || t.id
    AND e.state IN ('pending', 'leased', 'dead')
)
ORDER BY
  CASE
    WHEN t.kind = 'collab' AND t.parent_task_id IS NULL AND t.goal_task_id IS NULL THEN 0
    WHEN t.kind = 'goal' THEN 1
    ELSE 2
  END,
  t.id
FOR NO KEY UPDATE OF t;
--> statement-breakpoint
-- A leased row keeps its state and lease: its owner may still be running.
UPDATE task_effects e
SET
  state = CASE WHEN e.state = 'leased' THEN e.state ELSE 'pending' END,
  available_at = CASE WHEN e.state = 'leased' THEN e.available_at ELSE now() END,
  attempts = CASE WHEN e.state = 'dead' THEN 0 ELSE e.attempts END,
  attempt_state = CASE WHEN e.state = 'dead' THEN NULL ELSE e.attempt_state END,
  dispatched_at = CASE WHEN e.state = 'dead' THEN NULL ELSE e.dispatched_at END,
  last_error = CASE WHEN e.state = 'dead' THEN NULL ELSE e.last_error END,
  failure_notice = CASE WHEN e.state = 'dead' THEN NULL ELSE e.failure_notice END,
  retry_attempts = 0,
  retry_first_failed_at = NULL,
  retry_not_before = NULL,
  retry_gave_up_at = NULL,
  retry_last_error = NULL,
  updated_at = now()
FROM task_states s
WHERE s.task_id = e.task_id
  AND s.phase = 'closed'
  AND s.cycle = e.origin_cycle
  AND e.effect_kind = 'db_repair'
  AND e.payload->>'repairKey' = 'terminal_teardown_backfill:' || e.task_id
  AND (
    (e.state = 'dead' AND e.retry_gave_up_at IS NOT NULL)
    OR (e.state IN ('pending', 'leased') AND e.retry_first_failed_at IS NOT NULL)
  );
