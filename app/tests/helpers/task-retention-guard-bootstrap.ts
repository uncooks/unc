import { migrationSql, migrationStatements } from "./migration-sql";

// pushSchema emits table DDL only. Exercise the same custom triggers as the
// production migration, including changes to their SQL in the template key.
const retentionPolicyTrigger = "CREATE TRIGGER task_retention_project_policy ";
const policySql = migrationStatements("_retire_scalar_repository_seed_triggers").find((statement) =>
  statement.trimStart().startsWith(retentionPolicyTrigger),
);
if (!policySql) throw new Error("Missing final task retention project policy trigger");

export const TASK_RETENTION_GUARD_BOOTSTRAP_SQL = `BEGIN;
${migrationStatements("_task_retention_cleanup_invalidation")
  .filter((statement) => !statement.trimStart().startsWith(retentionPolicyTrigger))
  .join("\n")}
${policySql}
${migrationSql("_task_retention_point_guard_locks")}
COMMIT;`;
