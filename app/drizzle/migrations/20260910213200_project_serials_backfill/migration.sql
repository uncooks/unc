UPDATE task_plan_cycle_claims AS claim
SET project_id = task.project_id
FROM tasks AS task
WHERE claim.task_id = task.id
  AND claim.project_id IS NULL;
--> statement-breakpoint
INSERT INTO task_plan_cycle_claims (project_id, task_id, cycle, created_at)
SELECT task.project_id, plan.task_id, COALESCE(plan.cycle, 1), MIN(plan.created_at)
FROM plans AS plan
JOIN tasks AS task ON task.id = plan.task_id
LEFT JOIN task_plan_cycle_claims AS claim
  ON claim.task_id = plan.task_id
  AND claim.cycle = COALESCE(plan.cycle, 1)
WHERE claim.task_id IS NULL
GROUP BY task.project_id, plan.task_id, COALESCE(plan.cycle, 1)
ON CONFLICT (task_id, cycle) DO NOTHING;
--> statement-breakpoint
UPDATE plans
SET cycle = 1
WHERE cycle IS NULL;
--> statement-breakpoint
WITH ranked AS (
  SELECT
    task_id,
    cycle,
    ROW_NUMBER() OVER (
      PARTITION BY project_id
      ORDER BY created_at, task_id, cycle
    )::integer AS number
  FROM task_plan_cycle_claims
)
UPDATE task_plan_cycle_claims AS claim
SET number = ranked.number
FROM ranked
WHERE claim.task_id = ranked.task_id
  AND claim.cycle = ranked.cycle
  AND claim.number IS NULL;
--> statement-breakpoint
WITH ranked AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY task_id, cycle
      ORDER BY created_at, id
    )::integer AS revision
  FROM plans
)
UPDATE plans AS plan
SET revision = ranked.revision
FROM ranked
WHERE plan.id = ranked.id
  AND plan.revision IS NULL;
--> statement-breakpoint
WITH ranked AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY project_id
      ORDER BY task_id, sequence, created_at, id
    )::integer AS number
  FROM task_results
)
UPDATE task_results AS result
SET number = ranked.number
FROM ranked
WHERE result.id = ranked.id
  AND result.number IS NULL;
--> statement-breakpoint
UPDATE validations AS validation
SET project_id = task.project_id
FROM tasks AS task
WHERE validation.task_id = task.id
  AND validation.project_id IS NULL;
--> statement-breakpoint
WITH ranked AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY project_id
      ORDER BY created_at, id
    )::integer AS number
  FROM validations
)
UPDATE validations AS validation
SET number = ranked.number
FROM ranked
WHERE validation.id = ranked.id
  AND validation.number IS NULL;
--> statement-breakpoint
WITH ranked AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY project_id
      ORDER BY created_at, id
    )::integer AS number
  FROM document_observations
)
UPDATE document_observations AS observation
SET number = ranked.number
FROM ranked
WHERE observation.id = ranked.id
  AND observation.number IS NULL;
--> statement-breakpoint
UPDATE documents
SET source_task_number = substring(source_task_wire FROM '^task_([0-9]+)$')::integer
WHERE source_task_number IS NULL
  AND source_task_wire ~ '^task_[0-9]+$';
--> statement-breakpoint
INSERT INTO project_serials (project_id, kind, value)
SELECT
  project.id,
  serial_kind.kind,
  CASE serial_kind.kind
    WHEN 'task'::project_serial_kind THEN COALESCE((SELECT MAX(task.number) FROM tasks AS task WHERE task.project_id = project.id), 0)
    WHEN 'plan'::project_serial_kind THEN COALESCE((SELECT MAX(claim.number) FROM task_plan_cycle_claims AS claim WHERE claim.project_id = project.id), 0)
    WHEN 'result'::project_serial_kind THEN COALESCE((SELECT MAX(result.number) FROM task_results AS result WHERE result.project_id = project.id), 0)
    WHEN 'validation'::project_serial_kind THEN COALESCE((SELECT MAX(validation.number) FROM validations AS validation WHERE validation.project_id = project.id), 0)
    WHEN 'observation'::project_serial_kind THEN COALESCE((SELECT MAX(observation.number) FROM document_observations AS observation WHERE observation.project_id = project.id), 0)
    WHEN 'document'::project_serial_kind THEN COALESCE((SELECT MAX(document.seq) FROM documents AS document WHERE document.project_id = project.id), 0)
  END::integer
FROM projects AS project
CROSS JOIN unnest(ARRAY[
  'task'::project_serial_kind,
  'plan'::project_serial_kind,
  'result'::project_serial_kind,
  'validation'::project_serial_kind,
  'observation'::project_serial_kind,
  'document'::project_serial_kind
]) AS serial_kind(kind)
ON CONFLICT (project_id, kind) DO UPDATE
SET value = GREATEST(project_serials.value, EXCLUDED.value);
