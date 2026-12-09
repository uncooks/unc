import { sql, type SQL } from "drizzle-orm";

/** Active task states for coordinators assigned to a single runtime. */
export function runtimeCoordinatorStatesSql(runtimeId: string | SQL): SQL {
  // Keep both indexed restrictions visible to the planner: it can drive the
  // join from either a sparse runtime or a sparse active-phase cohort.
  return sql`SELECT coordinator.task_id, state.phase, state.assess_mode
    FROM agents coordinator
    JOIN task_states state ON state.task_id = coordinator.task_id
    WHERE coordinator.runtime_id = ${runtimeId} AND coordinator.wire_name = 'coordinator'
      AND state.phase IN ('plan', 'execute', 'assess')`;
}
