import { runtimeTaskEligibleSql } from "@/server/runtime/ownership";
import { sql, type SQL } from "drizzle-orm";
import { runtimeConnectedSql, runtimePlaceableSql } from "@/server/runtime/presence";

interface TaskRuntimeCandidateQuery {
  taskId: string | SQL;
  /** A dispatched owner or validation reservation fixes placement before the task pin. */
  forcedRuntimeId?: SQL;
  /** Explicit selection is mandatory after the task pin; retained affinity is only ordering. */
  explicitRuntimeId?: SQL;
  placementAllowed?: SQL;
  agentId?: number | SQL;
  /** A SQL boolean lets one candidate subquery serve both affinity policies. */
  preferAffinity?: boolean | SQL;
  /**
   * `placeable` admits deliberately idle runtimes as placement targets and
   * orders them after connected ones within each preference tier.
   * `connected` keeps retry-deadline accounting on fresh sessions only.
   */
  presence: "placeable" | "connected";
  now?: Date | SQL;
  /** Include each candidate's connection start when aggregating its retry clock. */
  includeConnectedStart?: boolean;
}

/** Task-eligible candidates shared by recovery, effect routing and retry deadlines. */
export function taskRuntimeCandidateIdsSql(input: TaskRuntimeCandidateQuery): SQL {
  const affinity =
    input.agentId === undefined
      ? sql`NULL::text`
      : sql`(SELECT a.runtime_id FROM agents a WHERE a.id = ${input.agentId}
        AND a.task_id = placement_task.id)`;
  // Keep the exact task lookup separate from the runtime/project join search.
  // The fence bounds planning memory when several candidate reads share a claim.
  return sql`SELECT runtimes.id
    ${input.includeConnectedStart ? sql`, coalesce(runtimes.connected_at, runtimes.connection_lease_at) AS connected_start` : sql``}
    FROM runtimes
    JOIN (SELECT id, project_id, runtime_id, created_by FROM tasks
      WHERE id = ${input.taskId} OFFSET 0) placement_task ON true
    JOIN projects placement_project ON placement_project.id = placement_task.project_id
    WHERE runtimes.id = coalesce(${input.forcedRuntimeId ?? sql`NULL::text`},
      placement_task.runtime_id, ${input.explicitRuntimeId ?? sql`NULL::text`}, runtimes.id)
      AND (${input.placementAllowed ?? sql`true`})
      AND ${input.presence === "placeable" ? runtimePlaceableSql(input.now) : runtimeConnectedSql(input.now)}
      AND ${runtimeTaskEligibleSql("runtimes", sql`placement_project.account_id`, sql`placement_task.created_by`)}
    ${
      input.preferAffinity === undefined
        ? sql``
        : sql`ORDER BY CASE
      WHEN ${input.preferAffinity} AND runtimes.id = ${affinity} THEN -1
      WHEN runtimes.assignee_user_id = placement_task.created_by THEN 0
      WHEN runtimes.assignee_user_id IS NULL THEN 1
      WHEN runtimes.id = ${affinity} THEN 2 ELSE 3 END, runtimes.status <> 'connected', runtimes.id`
    }`;
}
