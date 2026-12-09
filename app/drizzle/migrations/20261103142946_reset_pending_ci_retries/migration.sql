UPDATE forge_ci_head_states
SET retry_attempts = 0,
    retry_not_before = NULL,
    retry_last_error = NULL,
    retry_first_failed_at = NULL,
    retry_gave_up_at = NULL,
    due_at = clock_timestamp(),
    demand_revision = demand_revision + 1
WHERE retry_last_error = 'ci_inventory_pending';
