CREATE STATISTICS IF NOT EXISTS task_effects_kind_state_stats (mcv) ON effect_kind, state FROM task_effects;
--> statement-breakpoint
ANALYZE task_effects;
