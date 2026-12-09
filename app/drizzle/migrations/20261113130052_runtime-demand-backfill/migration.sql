UPDATE task_effects
SET demand_at = created_at, demand_order_id = id::text
WHERE state IN ('pending', 'leased', 'ambiguous');
--> statement-breakpoint
UPDATE fork_spawn_attempts
SET demand_at = created_at, demand_order_id = attempt_id
WHERE state IN ('dispatching', 'reissue_pending');
