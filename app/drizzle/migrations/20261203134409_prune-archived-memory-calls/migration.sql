-- Archived memory calls are kept for 5 × the project's task retention (elapsed 86,400-second days);
-- NULL retention keeps them. Task retention prunes later expiry; this clears the existing backlog once.
DELETE FROM "analytics_archived_memory_calls" m
USING "analytics_archived_tasks" ar, "projects" p
WHERE ar.task_id = m.task_id
  AND p.id = ar.project_id
  AND p.task_data_retention_days IS NOT NULL
  AND m.created_at < now() - make_interval(secs => 5 * p.task_data_retention_days * 86400);
