UPDATE forge_ci_head_states
SET due_at = GREATEST(clock_timestamp(), retry_not_before),
    demand_revision = demand_revision + 1,
    updated_at = clock_timestamp()
WHERE inventory_status IS NULL OR covered_demand_revision IS NULL;
