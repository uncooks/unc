SELECT task_states.phase <> 'closed' AND EXISTS (
  SELECT 1 FROM agents WHERE agents.task_id = tasks.id AND agents.state = 'working'
    AND (agents.pid IS NOT NULL OR agents.state NOT IN ('unknown', 'errored'))
) AS working,
task_states.phase <> 'closed' AND EXISTS (
  SELECT 1 FROM agents WHERE agents.task_id = tasks.id AND agents.state = 'dreaming'
    AND (agents.pid IS NOT NULL OR agents.state NOT IN ('unknown', 'errored'))
) AS dreaming
FROM tasks INNER JOIN task_states ON tasks.id = task_states.task_id WHERE tasks.id = $1
