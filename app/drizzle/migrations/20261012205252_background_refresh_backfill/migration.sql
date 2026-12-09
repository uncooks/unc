UPDATE provider_event_receipts receipt
SET repair_due_at = now()
FROM result_reviews review, task_results result, result_attempts attempt, task_states state, projects project
WHERE review.provider_event_receipt_id = receipt.id
  AND result.task_id = receipt.task_id AND result.state = 'open'
  AND attempt.id = result.current_attempt_id AND attempt.state = 'submitted'
  AND state.task_id = receipt.task_id AND project.id = receipt.project_id
  AND receipt.event_kind = 'pull_request_merged' AND receipt.resolution = 'matched'
  AND review.decision = 'provider_merge' AND review.state = 'committed'
  AND review.attempt_id <> attempt.id
  AND state.phase = 'closed' AND state.outcome = 'success' AND state.closure_cause = 'pr_merged'
  AND NOT EXISTS (
    SELECT 1 FROM provider_event_receipts repair_receipt
    WHERE repair_receipt.project_id = receipt.project_id
      AND repair_receipt.provider = receipt.provider
      AND repair_receipt.delivery_id = 'provider-status:result-binding-repair:' || result.task_id || ':' || attempt.id
  );
--> statement-breakpoint
UPDATE artifacts artifact
SET ci_next_check_at = now()
FROM task_states state
WHERE state.task_id = artifact.task_id AND state.phase <> 'closed'
  AND artifact.type = 'pr' AND artifact.pr_number IS NOT NULL
  AND jsonb_path_exists(
    artifact.ref_data,
    '$.keyvalue() ? ((@.key like_regex "^ci_") && !(@.key like_regex "_err$") && @.value == "running")'
  );
--> statement-breakpoint
UPDATE artifacts artifact
SET mergeability_next_check_at = now(), mergeability_check_attempts = 0
FROM tasks task, projects project
WHERE task.id = artifact.task_id AND project.id = task.project_id
  AND artifact.type = 'pr' AND artifact.pr_number IS NOT NULL
  AND artifact.ref_data->>'merge_conflict' = 'checking'
  AND project.nudge_on_merge_conflict;
--> statement-breakpoint
WITH pending AS (
  SELECT id AS project_id,
    flags->'chunkGraphRefresh'->>'dirtySince' AS dirty_since,
    flags->'chunkGraphRefresh'->>'writtenAt' AS written_at
  FROM projects
  WHERE flags ? 'chunkGraphRefresh'
), validated AS (
  SELECT *,
    dirty_since ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
    AND written_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
    AND pg_input_is_valid(dirty_since, 'timestamp with time zone')
    AND pg_input_is_valid(written_at, 'timestamp with time zone') AS valid_timestamps
  FROM pending
)
INSERT INTO memory_graph_work (project_id, dirty_since, written_at, revision, available_at)
SELECT project_id,
  CASE WHEN valid_timestamps THEN dirty_since::timestamptz ELSE now() END,
  CASE WHEN valid_timestamps THEN written_at::timestamptz ELSE now() END,
  1, now()
FROM validated;
--> statement-breakpoint
UPDATE projects SET flags = flags - 'chunkGraphRefresh'
WHERE flags ? 'chunkGraphRefresh';
