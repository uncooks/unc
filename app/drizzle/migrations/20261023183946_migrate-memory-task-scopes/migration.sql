DO $$
BEGIN
  UPDATE task_effects SET state = 'dead', last_error = 'obsolete goal memory cleanup',
    lease_token = NULL, lease_expires_at = NULL, updated_at = date_trunc('milliseconds', now())
  WHERE effect_kind = 'webhook_goal_memory_cleanup' AND state IN ('pending', 'leased', 'ambiguous');
  DELETE FROM pending_agent_inputs WHERE dispatch_claimed_at IS NULL
    AND (notification_id LIKE 'goal-cleanup:' || task_id || ':%' OR kind = 'goal_memory_cleanup');
  UPDATE tasks SET goal_drop_pending_at = NULL WHERE goal_drop_pending_at IS NOT NULL;
  UPDATE memory_changelog c SET project_id = m.project_id, seq = m.seq
  FROM memories m WHERE c.memory_id = m.id;

  CREATE TEMP TABLE promoted_memory_scopes ON COMMIT DROP AS
  WITH RECURSIVE promoted(id) AS (
    SELECT m.id FROM memories m JOIN task_states s ON s.task_id = m.task_id
    WHERE m.task_id IS NOT NULL AND (
      s.outcome = 'success' OR m.read_only OR EXISTS (
        SELECT 1 FROM memory_connections c JOIN memories source ON source.id = c.from_memory
        WHERE c.to_memory = m.id AND source.task_id IS DISTINCT FROM m.task_id
      )
    )
    UNION
    SELECT target.id FROM promoted p JOIN memory_connections c ON c.from_memory = p.id
      JOIN memories target ON target.id = c.to_memory WHERE target.task_id IS NOT NULL
  ) SELECT id FROM promoted;

  CREATE TEMP TABLE converted_memory_scopes ON COMMIT DROP AS
  SELECT m.*, s.cycle, 'migrated' || md5(m.id) AS stage_id
  FROM memories m JOIN task_states s ON s.task_id = m.task_id
    JOIN tasks t ON t.id = m.task_id
  WHERE m.task_id IS NOT NULL AND s.outcome IS DISTINCT FROM 'abandoned'
    AND (s.outcome IS DISTINCT FROM 'error' OR t.error_archived_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM promoted_memory_scopes p WHERE p.id = m.id);

  INSERT INTO memory_stages (id, project_id, owner_task_id, cycle, seq, op, status,
    revision, base_kind, description, content, kind_id, visibility, "references",
    description_embedding, created_at, updated_at)
  SELECT m.stage_id, m.project_id, m.task_id, m.cycle, m.seq, 'create', 'pending',
    1, 'none', m.description, m.content, m.kind_id, m.visibility,
    coalesce((SELECT jsonb_agg(jsonb_build_object('seq', target.seq, 'label', c.label,
      'position', c.position) ORDER BY c.position, c.id)
      FROM memory_connections c JOIN memories target ON target.id = c.to_memory
      WHERE c.from_memory = m.id), '[]'::jsonb),
    m.description_embedding, m.created_at, m.updated_at
  FROM converted_memory_scopes m;

  INSERT INTO memory_stage_chunks (id, stage_id, chunk_index, kind, text, char_start,
    char_end, vector, created_at)
  SELECT 'migrated' || md5(c.id), m.stage_id, c.chunk_index, c.kind, c.text,
    c.char_start, c.char_end, c.vector, c.created_at
  FROM memory_chunks c JOIN converted_memory_scopes m ON m.id = c.memory_id;

  INSERT INTO memory_changelog (id, project_id, seq, stage_id, task_id, status,
    action, rationale, diff)
  SELECT m.stage_id, m.project_id, m.seq, m.stage_id, m.task_id, 'pending',
    'memory-created', 'migrated from task scope',
    jsonb_build_object('type', 'memory', 'description', jsonb_build_object('old', NULL, 'new', m.description),
      'content', jsonb_build_object('old', NULL, 'new', m.content))
  FROM converted_memory_scopes m;

  UPDATE memories m SET task_id = NULL
  WHERE EXISTS (SELECT 1 FROM promoted_memory_scopes p WHERE p.id = m.id);
  DELETE FROM memories WHERE task_id IS NOT NULL;

  DELETE FROM result_items i
  WHERE i.registered_type = 'artifact'
    AND (EXISTS (SELECT 1 FROM artifacts a WHERE a.id = i.artifact_id
      AND a.type IN ('memory-created', 'memory-updated', 'memory-deleted'))
      OR i.display_metadata->'artifactSnapshot'->>'type' IN ('memory-created', 'memory-updated', 'memory-deleted'))
    AND NOT EXISTS (SELECT 1 FROM result_attempt_publications p WHERE p.attempt_id = i.attempt_id AND p.primary_item_id = i.id)
    AND NOT EXISTS (SELECT 1 FROM result_reviews r WHERE r.attempt_id = i.attempt_id AND r.item_id = i.id);
END $$;
