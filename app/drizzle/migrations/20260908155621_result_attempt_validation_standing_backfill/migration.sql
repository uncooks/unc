WITH latest_lifecycle_fact AS (
  SELECT DISTINCT ON (attempt.id)
    attempt.id AS attempt_id,
    CASE
      WHEN event.event_type = 'ValidationUnavailable' THEN 'unavailable'
      WHEN event.event_type = 'ResultValidationStarted' THEN 'running'
      WHEN event.event_type = 'ResultValidationCompleted'
        AND event.payload->>'verdict' = 'FAIL' THEN 'failed'
      ELSE NULL
    END AS validation_standing
  FROM result_attempts AS attempt
  JOIN events AS event
    ON event.task_id = attempt.task_id
    AND event.lifecycle_subject_kind = 'task'
    AND event.lifecycle_task_id = attempt.task_id
    AND event.event_type IN (
      'ValidationUnavailable',
      'ResultValidationStarted',
      'ResultValidationCompleted',
      'ResultValidationErrored',
      'ResultValidationCancelled'
    )
    AND event.payload->'owner'->>'kind' = 'result'
    AND event.payload->'owner'->>'attemptId' = attempt.id
    AND (event.payload->>'cycle')::integer = attempt.cycle
  ORDER BY attempt.id, event.created_at DESC, event.id DESC
), latest_linked_validation AS (
  SELECT DISTINCT ON (link.attempt_id)
    link.attempt_id,
    CASE
      WHEN validation.status = 'running' THEN 'running'
      WHEN validation.status = 'completed' AND validation.verdict = 'FAIL' THEN 'failed'
      ELSE NULL
    END AS validation_standing
  FROM result_validation_links AS link
  JOIN validations AS validation
    ON validation.id = link.validation_id
    AND validation.task_id = link.validation_task_id
  ORDER BY link.attempt_id, validation.created_at DESC, validation.id DESC
), current_standing AS (
  SELECT
    attempt.id AS attempt_id,
    CASE
      WHEN lifecycle.attempt_id IS NOT NULL THEN lifecycle.validation_standing
      ELSE validation.validation_standing
    END AS validation_standing
  FROM result_attempts AS attempt
  LEFT JOIN latest_lifecycle_fact AS lifecycle ON lifecycle.attempt_id = attempt.id
  LEFT JOIN latest_linked_validation AS validation ON validation.attempt_id = attempt.id
  WHERE lifecycle.attempt_id IS NOT NULL OR validation.attempt_id IS NOT NULL
)
UPDATE result_attempts AS attempt
SET validation_standing = current.validation_standing
FROM current_standing AS current
WHERE attempt.id = current.attempt_id;
