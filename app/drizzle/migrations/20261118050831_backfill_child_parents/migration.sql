UPDATE tasks SET parent_task_id = goal_task_id WHERE goal_task_id IS NOT NULL;
