SELECT pg_advisory_xact_lock(20260917, 74238);--> statement-breakpoint
LOCK TABLE
  documents,
  document_revisions,
  document_changelog,
  task_document_attachments,
  integration_action_receipts,
  result_items,
  document_observations
IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
DO $$
DECLARE
  conflict_id text;
BEGIN
  SELECT a.id INTO conflict_id
  FROM task_document_attachments a
  LEFT JOIN documents d ON d.id = a.document_id
  LEFT JOIN projects document_project ON document_project.id = d.project_id
  LEFT JOIN tasks t ON t.id = a.task_id
  LEFT JOIN projects task_project ON task_project.id = t.project_id
  WHERE d.project_id IS NULL
     OR document_project.account_id IS NULL
     OR t.project_id IS NULL
     OR task_project.account_id IS NULL
     OR a.document_project_id IS DISTINCT FROM d.project_id
     OR document_project.account_id IS DISTINCT FROM task_project.account_id
     OR (a.account_id IS NOT NULL
       AND a.account_id IS DISTINCT FROM document_project.account_id)
     OR (a.task_project_id IS NOT NULL
       AND a.task_project_id IS DISTINCT FROM t.project_id)
  ORDER BY a.id
  LIMIT 1;
  IF conflict_id IS NOT NULL THEN
    RAISE EXCEPTION 'document attachment identity is inconsistent: %', conflict_id;
  END IF;

  conflict_id := NULL;
  SELECT r.id INTO conflict_id
  FROM integration_action_receipts r
  LEFT JOIN tasks t ON t.id = r.task_id
  LEFT JOIN projects task_project ON task_project.id = t.project_id
  WHERE (r.task_id IS NULL AND r.acting_task_project_id IS NOT NULL)
     OR (r.task_id IS NOT NULL AND (
       t.project_id IS NULL
       OR task_project.account_id IS NULL
       OR r.account_id IS DISTINCT FROM task_project.account_id
       OR (r.acting_task_project_id IS NOT NULL
         AND r.acting_task_project_id IS DISTINCT FROM t.project_id)
     ))
  ORDER BY r.id
  LIMIT 1;
  IF conflict_id IS NOT NULL THEN
    RAISE EXCEPTION 'provider receipt task identity is inconsistent: %', conflict_id;
  END IF;

  conflict_id := NULL;
  SELECT i.id INTO conflict_id
  FROM result_items i
  LEFT JOIN document_observations o ON o.id = i.provider_observation_id
  WHERE i.registered_type = 'provider_observation'
    AND i.provider_observation_id IS NOT NULL
    AND (o.document_id IS NULL OR i.document_id IS NOT NULL
      AND i.document_id IS DISTINCT FROM o.document_id)
  ORDER BY i.id
  LIMIT 1;
  IF conflict_id IS NOT NULL THEN
    RAISE EXCEPTION 'Result observation source identity is inconsistent: %', conflict_id;
  END IF;

  conflict_id := NULL;
  SELECT d.id INTO conflict_id
  FROM documents d
  LEFT JOIN document_revisions r ON r.id = d.current_revision_id
  WHERE d.state = 'live'
    AND (d.current_revision_id IS NULL
      OR d.version IS NULL
      OR d.kind IS NULL
      OR r.id IS DISTINCT FROM d.current_revision_id
      OR r.project_id IS DISTINCT FROM d.project_id
      OR r.document_id IS DISTINCT FROM d.id
      OR r.version IS DISTINCT FROM d.version)
  ORDER BY d.id
  LIMIT 1;
  IF conflict_id IS NOT NULL THEN
    RAISE EXCEPTION 'live document current revision identity is inconsistent: %', conflict_id;
  END IF;

  conflict_id := NULL;
  SELECT d.id INTO conflict_id
  FROM documents d
  JOIN document_revisions r ON r.id = d.current_revision_id
  WHERE d.state = 'live'
    AND r.kind IS NOT NULL
    AND r.kind IS DISTINCT FROM d.kind
  ORDER BY d.id
  LIMIT 1;
  IF conflict_id IS NOT NULL THEN
    RAISE EXCEPTION 'live document current revision kind identity is inconsistent: %', conflict_id;
  END IF;

  conflict_id := NULL;
  SELECT d.id INTO conflict_id
  FROM documents d
  JOIN document_changelog c ON c.document_id_snapshot = d.id
  WHERE d.state = 'live'
  GROUP BY d.id, c.document_version
  HAVING count(*) > 1
  ORDER BY d.id
  LIMIT 1;
  IF conflict_id IS NOT NULL THEN
    RAISE EXCEPTION 'document changelog version identity is inconsistent: %', conflict_id;
  END IF;
END
$$;--> statement-breakpoint
UPDATE task_document_attachments a
SET account_id = document_project.account_id,
    task_project_id = t.project_id
FROM documents d
JOIN projects document_project ON document_project.id = d.project_id
JOIN tasks t ON true
JOIN projects task_project ON task_project.id = t.project_id
WHERE d.id = a.document_id
  AND t.id = a.task_id
  AND document_project.account_id = task_project.account_id
  AND (a.account_id IS NULL OR a.task_project_id IS NULL);--> statement-breakpoint
UPDATE integration_action_receipts r
SET acting_task_project_id = t.project_id
FROM tasks t
JOIN projects task_project ON task_project.id = t.project_id
WHERE t.id = r.task_id
  AND r.account_id = task_project.account_id
  AND r.acting_task_project_id IS NULL;--> statement-breakpoint
UPDATE result_items i
SET document_id = o.document_id
FROM document_observations o
WHERE o.id = i.provider_observation_id
  AND i.registered_type = 'provider_observation'
  AND i.document_id IS NULL;--> statement-breakpoint
UPDATE document_revisions r
SET kind = d.kind
FROM documents d
WHERE d.state = 'live'
  AND r.id = d.current_revision_id
  AND r.kind IS NULL;--> statement-breakpoint
DO $$
DECLARE
  conflict_id text;
BEGIN
  WITH RECURSIVE kind_proof AS (
    SELECT d.id AS document_id, d.project_id, d.version, d.kind
    FROM documents d
    WHERE d.state = 'live'

    UNION ALL

    SELECT p.document_id, p.project_id, p.version - 1,
      CASE
        WHEN NOT (c.diff ? 'kind') THEN p.kind
        WHEN jsonb_typeof(c.diff -> 'kind') = 'object'
          AND jsonb_typeof(c.diff #> '{kind,new}') = 'string'
          AND c.diff #>> '{kind,new}' = p.kind
          AND jsonb_typeof(c.diff #> '{kind,old}') = 'string'
          THEN c.diff #>> '{kind,old}'
        ELSE NULL
      END
    FROM kind_proof p
    JOIN document_changelog c
      ON c.document_id_snapshot = p.document_id
     AND c.document_version = p.version
    JOIN document_revisions previous_revision
      ON previous_revision.document_id = p.document_id
     AND previous_revision.version = p.version - 1
     AND previous_revision.project_id = p.project_id
    WHERE p.version > 1
      AND CASE
        WHEN NOT (c.diff ? 'kind') THEN p.kind
        WHEN jsonb_typeof(c.diff -> 'kind') = 'object'
          AND jsonb_typeof(c.diff #> '{kind,new}') = 'string'
          AND c.diff #>> '{kind,new}' = p.kind
          AND jsonb_typeof(c.diff #> '{kind,old}') = 'string'
          THEN c.diff #>> '{kind,old}'
        ELSE NULL
      END IS NOT NULL
  )
  SELECT r.id INTO conflict_id
  FROM kind_proof p
  JOIN document_revisions r
    ON r.document_id = p.document_id
   AND r.version = p.version
   AND r.project_id = p.project_id
  WHERE r.kind IS NOT NULL AND r.kind IS DISTINCT FROM p.kind
  ORDER BY r.id
  LIMIT 1;

  IF conflict_id IS NOT NULL THEN
    RAISE EXCEPTION 'document revision kind identity is inconsistent: %', conflict_id;
  END IF;
END
$$;--> statement-breakpoint
WITH RECURSIVE kind_proof AS (
  SELECT d.id AS document_id, d.project_id, d.version, d.kind
  FROM documents d
  WHERE d.state = 'live'

  UNION ALL

  SELECT p.document_id, p.project_id, p.version - 1,
    CASE
      WHEN NOT (c.diff ? 'kind') THEN p.kind
      WHEN jsonb_typeof(c.diff -> 'kind') = 'object'
        AND jsonb_typeof(c.diff #> '{kind,new}') = 'string'
        AND c.diff #>> '{kind,new}' = p.kind
        AND jsonb_typeof(c.diff #> '{kind,old}') = 'string'
        THEN c.diff #>> '{kind,old}'
      ELSE NULL
    END
  FROM kind_proof p
  JOIN document_changelog c
    ON c.document_id_snapshot = p.document_id
   AND c.document_version = p.version
  JOIN document_revisions previous_revision
    ON previous_revision.document_id = p.document_id
   AND previous_revision.version = p.version - 1
   AND previous_revision.project_id = p.project_id
  WHERE p.version > 1
    AND CASE
      WHEN NOT (c.diff ? 'kind') THEN p.kind
      WHEN jsonb_typeof(c.diff -> 'kind') = 'object'
        AND jsonb_typeof(c.diff #> '{kind,new}') = 'string'
        AND c.diff #>> '{kind,new}' = p.kind
        AND jsonb_typeof(c.diff #> '{kind,old}') = 'string'
        THEN c.diff #>> '{kind,old}'
      ELSE NULL
    END IS NOT NULL
)
UPDATE document_revisions r
SET kind = p.kind
FROM kind_proof p
WHERE r.document_id = p.document_id
  AND r.version = p.version
  AND r.project_id = p.project_id
  AND r.kind IS NULL;--> statement-breakpoint
DO $$
DECLARE
  failure text;
BEGIN
  SELECT string_agg(name || '=' || count::text, ', ' ORDER BY name) INTO failure
  FROM (
    SELECT 'attachments' AS name, count(*) AS count
    FROM task_document_attachments
    WHERE account_id IS NULL OR task_project_id IS NULL

    UNION ALL

    SELECT 'receipts', count(*)
    FROM integration_action_receipts
    WHERE (task_id IS NULL) <> (acting_task_project_id IS NULL)

    UNION ALL

    SELECT 'resultItems', count(*)
    FROM result_items
    WHERE (registered_type = 'document_revision'
        AND ((document_id IS NULL) <> (document_revision_id IS NULL)
          OR document_proposal_id IS NOT NULL OR provider_observation_id IS NOT NULL))
      OR (registered_type = 'document_proposal'
        AND ((document_id IS NULL) <> (document_proposal_id IS NULL)
          OR document_revision_id IS NOT NULL OR provider_observation_id IS NOT NULL))
      OR (registered_type = 'provider_observation'
        AND ((document_id IS NULL) <> (provider_observation_id IS NULL)
          OR document_revision_id IS NOT NULL OR document_proposal_id IS NOT NULL))
      OR (registered_type NOT IN (
          'document_revision', 'document_proposal', 'provider_observation'
        ) AND (document_id IS NOT NULL OR document_revision_id IS NOT NULL
          OR document_proposal_id IS NOT NULL OR provider_observation_id IS NOT NULL))

    UNION ALL

    SELECT 'currentRevisions', count(*)
    FROM documents d
    LEFT JOIN document_revisions r ON r.id = d.current_revision_id
    WHERE d.state = 'live' AND (
      r.id IS NULL OR r.document_id <> d.id OR r.project_id <> d.project_id
      OR r.version <> d.version OR r.kind IS DISTINCT FROM d.kind
    )
  ) failures
  WHERE count <> 0;

  IF failure IS NOT NULL THEN
    RAISE EXCEPTION 'direct document backfill postconditions failed: %', failure;
  END IF;
END
$$;
