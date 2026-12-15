import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

// pushSchema emits table DDL only. Exercise the same custom triggers as the
// production migration, including changes to their SQL in the template key.
const migrations = path.join(process.cwd(), "drizzle", "migrations");
const migration = readdirSync(migrations).find((name) =>
  name.endsWith("_task_retention_cleanup_invalidation"),
);
if (!migration) throw new Error("Missing task retention cleanup invalidation migration");

export const TASK_RETENTION_GUARD_BOOTSTRAP_SQL = `BEGIN;
${readFileSync(path.join(migrations, migration, "migration.sql"), "utf8")}
COMMIT;`;
