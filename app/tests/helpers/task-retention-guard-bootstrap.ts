import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

// pushSchema emits table DDL only. Exercise the same custom triggers as the
// production migration, including changes to their SQL in the template key.
const migrations = path.join(process.cwd(), "drizzle", "migrations");
function migrationSql(suffix: string): string {
  const name = readdirSync(migrations).find((entry) => entry.endsWith(suffix));
  if (!name) throw new Error(`Missing retention migration ending in ${suffix}`);
  return readFileSync(path.join(migrations, name, "migration.sql"), "utf8");
}

const retentionPolicyTrigger = "CREATE TRIGGER task_retention_project_policy ";
const policySql = migrationSql("_retire_scalar_repository_seed_triggers")
  .split("--> statement-breakpoint")
  .find((statement) => statement.trimStart().startsWith(retentionPolicyTrigger));
if (!policySql) throw new Error("Missing final task retention project policy trigger");

export const TASK_RETENTION_GUARD_BOOTSTRAP_SQL = `BEGIN;
${migrationSql("_task_retention_cleanup_invalidation")
  .split("--> statement-breakpoint")
  .filter((statement) => !statement.trimStart().startsWith(retentionPolicyTrigger))
  .join("\n")}
${policySql}
${migrationSql("_task_retention_point_guard_locks")}
COMMIT;`;
