-- Durable coordinator obligations retain exact-head ownership across runtime outages.
UPDATE task_effects e SET state = 'pending', available_at = now(),
  retry_not_before = NULL, retry_gave_up_at = NULL, lease_token = NULL,
  lease_expires_at = NULL, attempt_state = NULL, last_error = NULL, updated_at = now()
WHERE e.effect_kind = 'memory_repair_coordinator' AND e.state = 'dead'
  AND e.last_error LIKE 'needs human resolution:%'
  AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(e.payload->'notice'->'heads') h
    JOIN memory_stages s ON s.id = h->>'stageId'
      AND s.revision = (h->>'revision')::integer AND s.status = 'conflict'
      AND s.owner_task_id = e.task_id
  );
--> statement-breakpoint
-- Every closed-success conflict receives an owner independent of a Result attempt.
INSERT INTO task_effects (id, task_id, origin_key, origin_cycle, effect_kind, target, payload)
SELECT gen_random_uuid()::text, t.id,
  'terminal_memory_repair:' || t.id || ':' || to_char(st.phase_changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  st.cycle, 'terminal_memory_repair',
  to_char(st.phase_changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  jsonb_build_object(
    'projectId', t.project_id,
    'closureStamp', jsonb_build_object('kind', 'success', 'stamp', to_char(st.phase_changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    'closedCycle', st.cycle, 'closureCause', coalesce(st.closure_cause, 'unknown'),
    'heads', jsonb_agg(jsonb_build_object('stageId', s.id, 'revision', s.revision, 'seq', s.seq) ORDER BY s.id),
    'repairCycle', NULL, 'repairOnly', false)
FROM tasks t JOIN task_states st ON st.task_id = t.id
JOIN memory_stages s ON s.owner_task_id = t.id AND s.status = 'conflict'
WHERE st.phase = 'closed' AND st.outcome = 'success' AND t.error_archived_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM task_effects e WHERE e.task_id = t.id
      AND e.effect_kind = 'terminal_memory_repair' AND e.origin_cycle = st.cycle
      AND e.state IN ('pending', 'leased', 'ambiguous')
  )
GROUP BY t.id, st.cycle, st.closure_cause, st.phase_changed_at
ON CONFLICT (task_id, origin_key, effect_kind, target) DO NOTHING;
