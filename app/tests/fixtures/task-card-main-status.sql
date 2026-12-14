SELECT task_states.phase <> 'closed' AND EXISTS (
  SELECT 1 FROM agents WHERE agents.task_id = tasks.id AND agents.state = 'working'
    AND (agents.pid IS NOT NULL OR agents.state NOT IN ('unknown', 'errored'))
) AS working,
task_states.phase <> 'closed' AND EXISTS (
  SELECT 1 FROM agents WHERE agents.task_id = tasks.id AND agents.state = 'dreaming'
    AND (agents.pid IS NOT NULL OR agents.state NOT IN ('unknown', 'errored'))
) AS dreaming,
false AS waiting,
task_states.phase <> 'closed' AND EXISTS (
  SELECT 1 FROM agents input_target
  JOIN pending_agent_inputs ON pending_agent_inputs.target_agent_id = input_target.id
  WHERE input_target.task_id = tasks.id AND input_target.state <> 'errored'
    AND (input_target.intentional_stop_at IS NULL OR input_target.stop_reason IN ('idle_ttl', 'dormancy_park'))
) AS input_pending
FROM tasks INNER JOIN task_states ON tasks.id = task_states.task_id WHERE tasks.id = $1
