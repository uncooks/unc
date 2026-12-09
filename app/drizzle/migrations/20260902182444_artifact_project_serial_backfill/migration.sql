WITH project_max AS (
  SELECT t.project_id, COALESCE(MAX(a.seq), 0)::integer AS legacy_max
  FROM tasks t
  LEFT JOIN artifacts a ON a.task_id = t.id
  GROUP BY t.project_id
), ranked AS (
  SELECT
    a.id,
    t.project_id,
    a.seq AS legacy_task_seq,
    (pm.legacy_max + ROW_NUMBER() OVER (
      PARTITION BY t.project_id
      ORDER BY a.created_at, a.id
    ))::integer AS project_seq
  FROM artifacts a
  JOIN tasks t ON t.id = a.task_id
  JOIN project_max pm ON pm.project_id = t.project_id
)
UPDATE artifacts a
SET project_id = ranked.project_id,
    legacy_task_seq = ranked.legacy_task_seq,
    seq = ranked.project_seq
FROM ranked
WHERE a.id = ranked.id;
--> statement-breakpoint
UPDATE projects p
SET artifact_serial = serials.max_seq
FROM (
  SELECT project_id, COALESCE(MAX(seq), 0)::integer AS max_seq
  FROM artifacts
  WHERE project_id IS NOT NULL
  GROUP BY project_id
) serials
WHERE p.id = serials.project_id
  AND p.artifact_serial < serials.max_seq;
--> statement-breakpoint
UPDATE result_validation_links
SET validation_task_id = task_id
WHERE validation_task_id IS NULL;
