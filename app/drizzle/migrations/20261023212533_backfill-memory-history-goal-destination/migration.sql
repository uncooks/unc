-- Preserve private child contributions and goal-local history across retention.
UPDATE memory_changelog AS c
SET staged_goal_task_id = goal.owner_task_id,
    status = CASE WHEN goal.status = 'discarded' THEN 'discarded'::memory_changelog_status ELSE c.status END
FROM memory_stage_contributions AS contribution
JOIN memory_stages AS goal ON goal.id = contribution.goal_stage_id
WHERE c.stage_id = contribution.origin_stage_id
  AND goal.status IN ('pending', 'conflict', 'discarded');
--> statement-breakpoint
UPDATE memory_changelog AS c
SET staged_goal_task_id = stage.owner_task_id
FROM memory_stages AS stage
JOIN tasks AS owner ON owner.id = stage.owner_task_id
WHERE c.stage_id = stage.id AND owner.kind = 'goal'
  AND stage.status IN ('pending', 'conflict', 'discarded');
