UPDATE "task_effects"
SET "dispatch_connection_seq" = 0
WHERE "effect_kind" IN ('runtime_spawn', 'runtime_wake', 'runtime_input', 'runtime_stop', 'input_interrupt', 'replanning_interrupt')
  AND "state" IN ('leased', 'ambiguous')
  AND "attempt_state" = 'dispatched'
  AND "dispatch_connection_seq" IS NULL;
