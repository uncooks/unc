-- Switch replicas atomically: scheduler claim admission must not overlap reconciliation.
UPDATE task_scheduler_claims SET status = 'expired', expires_at = now()
WHERE status IN ('claimed', 'handoff');
--> statement-breakpoint
INSERT INTO task_effects (
  id, task_id, effect_kind, target, origin_key, origin_cycle, payload,
  state, available_at, demand_at, demand_order_id, delay_seconds
)
SELECT 'queue_free_release_v1:' || p.id || ':' || s.cycle,
  t.id, 'approved_plan_release', p.id,
  'queue_free_release_v1:' || p.id || ':' || s.cycle,
  s.cycle, jsonb_build_object('planId', p.id),
  'pending', now(), now(), 'queue_free_release_v1:' || p.id || ':' || s.cycle, 0
FROM tasks t
JOIN task_states s ON s.task_id = t.id
JOIN plans p ON p.task_id = t.id AND p.is_current AND p.cycle = s.cycle
WHERE s.phase = 'plan' AND s.plan_gate = 'approved_release_pending'
  AND p.approval_status = 'approved'
  AND NOT EXISTS (SELECT 1 FROM validation_rounds v
    WHERE v.task_id = t.id AND v.status = 'running')
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- Excluded nodes are boundaries, never traversal parents.
WITH RECURSIVE owned AS (
  SELECT g.id AS goal_id, g.project_id, t.id, 1 AS depth
  FROM tasks g JOIN tasks t ON t.project_id = g.project_id
    AND (t.goal_task_id = g.id OR t.related_task_id = g.id)
  WHERE g.kind = 'goal' AND t.promoted_to_backlog_at IS NULL
    AND (t.goal_task_id = g.id OR t.queue_id IS NULL OR EXISTS (
      SELECT 1 FROM queues q WHERE q.id = t.queue_id AND q.project_id = t.project_id
        AND q.kind = 'goal' AND q.goal_task_id = g.id
    ))
  UNION
  SELECT o.goal_id, o.project_id, t.id, o.depth + 1
  FROM owned o JOIN tasks t ON t.related_task_id = o.id AND t.project_id = o.project_id
  WHERE o.depth < 64 AND t.promoted_to_backlog_at IS NULL
    AND (t.goal_task_id = o.goal_id OR t.queue_id IS NULL OR EXISTS (
      SELECT 1 FROM queues q WHERE q.id = t.queue_id AND q.project_id = t.project_id
        AND q.kind = 'goal' AND q.goal_task_id = o.goal_id
    ))
), parents AS (
  SELECT id AS goal_id, project_id, id, 0 AS depth FROM tasks WHERE kind = 'goal'
  UNION
  SELECT goal_id, project_id, id, depth FROM owned
)
UPDATE tasks t SET promoted_to_backlog_at = now() FROM parents p
WHERE t.related_task_id = p.id AND t.project_id = p.project_id AND p.depth < 64
  AND t.promoted_to_backlog_at IS NULL
  AND t.goal_task_id IS DISTINCT FROM p.goal_id AND t.queue_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM queues q WHERE q.id = t.queue_id AND q.project_id = t.project_id
      AND q.kind = 'goal' AND q.goal_task_id = p.goal_id
  );
