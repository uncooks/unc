UPDATE tasks AS t
SET dormant_released_at = NULL
WHERE t.dormant_released_at IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM task_states AS s
    INNER JOIN task_dormant_episode_owners AS episode ON episode.task_id = s.task_id
    WHERE s.task_id = t.id
      AND s.phase = 'assess'
      AND s.assess_mode = 'dormant'
  );
