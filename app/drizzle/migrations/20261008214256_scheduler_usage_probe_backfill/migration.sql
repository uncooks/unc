UPDATE runtimes SET usage_probe_task_id = candidate.task_id,
  usage_probe_due_at = date_trunc('milliseconds', now()), usage_probe_seq = usage_probe_seq + 1
FROM (
  SELECT DISTINCT ON (runtime_id) runtime_id, task_id FROM agents
  WHERE runtime_id IS NOT NULL AND agent_config->>'type' = 'claude'
  ORDER BY runtime_id, id
) candidate WHERE runtimes.id = candidate.runtime_id AND runtimes.usage_probe_due_at IS NULL;
