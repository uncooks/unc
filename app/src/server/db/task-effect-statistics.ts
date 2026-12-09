/**
 * Effect kind and state are strongly correlated: pending rows are a small, kind-skewed slice.
 * Without a joint MCV list the planner multiplies their selectivities and underestimates
 * kind+state partial-index predicates (spawn-request backlogs), choosing full scans over the
 * ordered capped walks. Table-DDL test templates install the same statistics object.
 */
export const TASK_EFFECT_KIND_STATE_STATISTICS_SQL =
  "CREATE STATISTICS IF NOT EXISTS task_effects_kind_state_stats (mcv) ON effect_kind, state FROM task_effects;";
