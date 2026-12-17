CREATE OR REPLACE FUNCTION task_retention_invalidate(
  task_ids text[],
  project_ids text[] DEFAULT ARRAY[]::text[],
  prior_owner text DEFAULT NULL,
  prior_token text DEFAULT NULL
) RETURNS void LANGUAGE plpgsql VOLATILE
-- A plan cached while the guard table is small must still use the identity
-- index after a burst of new owners; a cached scan grows with every writer.
SET enable_seqscan = off
AS $$
DECLARE
  expected integer;
  endpoint record;
  target record;
BEGIN
  SELECT coalesce(array_agg(DISTINCT id), ARRAY[]::text[]) INTO task_ids
  FROM unnest(task_ids) AS i(id) WHERE id IS NOT NULL;
  SELECT coalesce(array_agg(DISTINCT id), ARRAY[]::text[]) INTO project_ids
  FROM unnest(project_ids) AS i(id) WHERE id IS NOT NULL;
  expected := cardinality(task_ids) + cardinality(project_ids);
  IF expected = 0 THEN
    RETURN;
  END IF;
  -- A VOLATILE function can take a fresh statement snapshot only at READ COMMITTED.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'task retention dependency writes require READ COMMITTED';
  END IF;
  FOR endpoint IN
    SELECT kind, owner_id FROM (
      SELECT 'project' AS kind, unnest(project_ids) AS owner_id
      UNION ALL
      SELECT 'task' AS kind, unnest(task_ids) AS owner_id
    ) AS requested ORDER BY kind, owner_id
  LOOP
    PERFORM 1 FROM task_retention_guards g
    WHERE g.kind = endpoint.kind AND g.owner_id = endpoint.owner_id
    FOR SHARE OF g;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'task retention guard missing for a dependency endpoint';
    END IF;
  END LOOP;

  -- This is a separate, fresh READ COMMITTED lookup after the waiting lock.
  -- Reusing the triggering statement snapshot can miss a newly enrolled
  -- claim when the statement began before enrollment committed.
  FOR target IN
    SELECT owner_id, token FROM (
      SELECT prior_owner AS owner_id, prior_token AS token WHERE prior_owner IS NOT NULL
      UNION
      SELECT coalesce(c.lease_owner_task_id, c.task_id), c.token
      FROM task_retention_claims c
      WHERE prior_owner IS NULL AND c.task_id = ANY(task_ids)
      UNION
      SELECT coalesce(c.lease_owner_task_id, c.task_id), c.token
      FROM tasks t JOIN task_retention_claims c ON c.task_id = t.id
      WHERE cardinality(project_ids) > 0 AND t.project_id = ANY(project_ids)
    ) AS owners
    ORDER BY owner_id, token
  LOOP
    UPDATE task_retention_cleanup_witnesses SET dirty = true
    WHERE owner_id = target.owner_id AND token = target.token AND NOT dirty;
  END LOOP;
END;
$$;
